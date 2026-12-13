/*
 * fault_sim.c - Grid fault & CPU-contention injector
 *
 * Copyright (c) 2026 Gridsentinel contributors
 * SPDX-License-Identifier: MIT
 *
 * Plays the role of the PCC measurement unit (PMU/IED). A SCHED_FIFO
 * priority-10 thread streams telemetry frames to protection_relay at 1 kHz
 * over QNX synchronous message passing (name_open + MsgSend). Every frame is
 * stamped with ClockCycles() immediately before MsgSend so the relay can
 * measure sample->trip latency.
 *
 * Modes
 *   fault_sim                         interactive menu (stream runs underneath)
 *   fault_sim --stream                automated demo cycle, loops forever
 *   fault_sim --stream --scenario 3   hold one scenario forever
 *   fault_sim --remote                line protocol on stdin, JSON on stdout
 *                                     (driven by dashboard/server.py over SSH)
 *
 * Options
 *   --hogs            start the 4 CPU-hog threads immediately
 *   --cycles N        number of automated cycles (0 = forever, default)
 *   --rate HZ         telemetry rate, 10..5000 (default 1000)
 *   --cpu N           pin the stream thread AND the hogs to CPU N
 *                     (worst case: everything fights for one core)
 *   --hog-prio P      hog priority, SCHED_OTHER 1..29 (default 9)
 *
 * Remote protocol (one command per line, one JSON reply line each)
 *   scenario <1..6>        1 normal  2 solar sag  3 blackout
 *                          4 over-frequency surge  5 voltage swell  6 custom
 *   custom <f> <V> <rocof> set the custom operating point (selects scenario 6)
 *   pv <0..100>            PV generation in % of rating
 *   hogs on|off
 *   reclose                sync-check & re-close (engages the synchronizer)
 *   unsafe                 unsafe re-close attempt (relay must refuse if out of sync)
 *   open                   operator islanding (open the PCC)
 *   status | ping | quit
 */
#include <errno.h>
#include <inttypes.h>
#include <math.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <stdarg.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include <sys/neutrino.h>
#include <sys/syspage.h>
#include <sys/dispatch.h>

#include "microgrid.h"

/* ------------------------------------------------------------------ */
/* Configuration                                                       */
/* ------------------------------------------------------------------ */
typedef struct {
    bool     stream;
    bool     remote;
    bool     hogs_at_start;
    int      fixed_scenario;    /* 0 = automated cycle */
    unsigned cycles;            /* 0 = forever */
    unsigned rate_hz;
    int      cpu;               /* -1 = no pinning */
    int      hog_prio;
    int      sim_prio;          /* SCHED_FIFO priority of the stream thread */
} sim_cfg_t;

static sim_cfg_t g_cfg = {
    .stream = false, .remote = false, .hogs_at_start = false, .fixed_scenario = 0,
    .cycles = 0, .rate_hz = MG_TELEMETRY_RATE_HZ, .cpu = -1,
    .hog_prio = MG_HOG_PRIORITY, .sim_prio = MG_SIM_PRIORITY
};

/* ------------------------------------------------------------------ */
/* Shared state                                                        */
/* ------------------------------------------------------------------ */
static volatile sig_atomic_t g_stop;
static atomic_uint   g_scenario = SCN_NORMAL;
static atomic_uint   g_pv_permille = 800;      /* 80.0 % */
static atomic_uint   g_hogs_active;
static atomic_bool   g_hogs_run;
static atomic_int    g_coid = -1;
static atomic_ulong  g_frames_sent;
static atomic_ulong  g_overruns;
static double        g_cycles_per_us;

static pthread_mutex_t g_custom_lock = PTHREAD_MUTEX_INITIALIZER;
static double g_custom_f = MG_NOMINAL_HZ, g_custom_v = MG_NOMINAL_V, g_custom_r = 0.0;

static pthread_t     g_hog_tid[MG_HOG_THREADS];
static pthread_t     g_stream_tid;

/* Last reply from the relay (stream thread writes, menu thread reads) */
static pthread_mutex_t    g_reply_lock = PTHREAD_MUTEX_INITIALIZER;
static grid_relay_reply_t g_last_reply;
static bool               g_have_reply;

/* Trip statistics for the automated summary */
static pthread_mutex_t g_stats_lock = PTHREAD_MUTEX_INITIALIZER;
static unsigned g_trips_seen;
static double   g_trip_us_sum, g_trip_us_max, g_trip_us_min = 1e12;

/* ------------------------------------------------------------------ */
/* Output: humans get text, --remote keeps stdout for JSON only        */
/* ------------------------------------------------------------------ */
static void say(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
static void say(const char *fmt, ...)
{
    va_list ap;
    va_start(ap, fmt);
    FILE *out = g_cfg.remote ? stderr : stdout;
    vfprintf(out, fmt, ap);
    va_end(ap);
    fflush(out);
}

static pthread_mutex_t g_json_lock = PTHREAD_MUTEX_INITIALIZER;
static void json_line(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
static void json_line(const char *fmt, ...)
{
    va_list ap;
    va_start(ap, fmt);
    pthread_mutex_lock(&g_json_lock);
    vfprintf(stdout, fmt, ap);
    fputc('\n', stdout);
    fflush(stdout);
    pthread_mutex_unlock(&g_json_lock);
    va_end(ap);
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */
static void on_signal(int signo)
{
    (void)signo;
    g_stop = 1;
}

static void sleep_ms(unsigned ms)
{
    struct timespec ts = { .tv_sec = ms / 1000u, .tv_nsec = (long)(ms % 1000u) * 1000000L };
    while (!g_stop && nanosleep(&ts, &ts) == -1 && errno == EINTR) {
        /* resume remaining time */
    }
}

static void timespec_add_ns(struct timespec *t, long ns)
{
    t->tv_nsec += ns;
    while (t->tv_nsec >= 1000000000L) {
        t->tv_nsec -= 1000000000L;
        t->tv_sec++;
    }
}

static int64_t timespec_diff_ns(const struct timespec *a, const struct timespec *b)
{
    return (int64_t)(a->tv_sec - b->tv_sec) * 1000000000LL + (a->tv_nsec - b->tv_nsec);
}

static void pin_to_cpu(int cpu, const char *who)
{
    if (cpu < 0) {
        return;
    }
    uintptr_t mask = (uintptr_t)1u << cpu;
    if (ThreadCtl(_NTO_TCTL_RUNMASK, (void *)mask) == -1) {
        say("sim: warning: cannot pin %s to cpu %d: %s\n", who, cpu, strerror(errno));
    }
}

/* xorshift32 noise in [-1, 1]: deterministic, lock-free, cheap */
static double noise(uint32_t *s)
{
    uint32_t x = *s;
    x ^= x << 13;
    x ^= x >> 17;
    x ^= x << 5;
    *s = x;
    return ((double)x / 2147483647.5) - 1.0;
}

static void synth(uint32_t scenario, uint32_t *rng, double *f, double *v, double *rocof)
{
    switch (scenario) {
    case SCN_SOLAR_SAG:         /* cloud cover: PV output collapses */
        *f     = 49.55 + 0.010 * noise(rng);
        *v     = 216.0 + 0.30  * noise(rng);
        *rocof = -0.10 + 0.020 * noise(rng);
        break;
    case SCN_BLACKOUT:          /* utility loss: under-frequency event */
        *f     = 48.40 + 0.020 * noise(rng);
        *v     = 182.0 + 0.50  * noise(rng);
        *rocof = -2.40 + 0.050 * noise(rng);
        break;
    case SCN_OVERFREQ:          /* generation surplus: over-frequency */
        *f     = 50.90 + 0.010 * noise(rng);
        *v     = 231.0 + 0.40  * noise(rng);
        *rocof = 0.05  + 0.020 * noise(rng);
        break;
    case SCN_SWELL:             /* capacitor switching: voltage swell 1.12 pu */
        *f     = 50.00 + 0.010 * noise(rng);
        *v     = 258.0 + 0.40  * noise(rng);
        *rocof = 0.00  + 0.020 * noise(rng);
        break;
    case SCN_CUSTOM:
        pthread_mutex_lock(&g_custom_lock);
        *f     = g_custom_f + 0.003 * noise(rng);
        *v     = g_custom_v + 0.10  * noise(rng);
        *rocof = g_custom_r + 0.005 * noise(rng);
        pthread_mutex_unlock(&g_custom_lock);
        break;
    default:                    /* healthy grid */
        *f     = 50.00 + 0.010 * noise(rng);
        *v     = 230.0 + 0.40  * noise(rng);
        *rocof =  0.00 + 0.020 * noise(rng);
        break;
    }
}

/* ------------------------------------------------------------------ */
/* Relay connection                                                    */
/* ------------------------------------------------------------------ */
static int connect_relay(unsigned timeout_ms)
{
    unsigned waited = 0;
    for (;;) {
        int coid = name_open(RELAY_CHANNEL_NAME, 0);
        if (coid != -1) {
            atomic_store(&g_coid, coid);
            return coid;
        }
        if (waited >= timeout_ms || g_stop) {
            return -1;
        }
        sleep_ms(250);
        waited += 250;
    }
}

static void record_reply(const grid_relay_reply_t *r)
{
    pthread_mutex_lock(&g_reply_lock);
    uint32_t prev_reclose = g_have_reply ? g_last_reply.state.reclose_count : r->state.reclose_count;
    g_last_reply = *r;
    g_have_reply = true;
    pthread_mutex_unlock(&g_reply_lock);

    if (r->event == MG_EVT_TRIP) {
        pthread_mutex_lock(&g_stats_lock);
        g_trips_seen++;
        g_trip_us_sum += r->state.last_trip_us;
        if (r->state.last_trip_us > g_trip_us_max) g_trip_us_max = r->state.last_trip_us;
        if (r->state.last_trip_us < g_trip_us_min) g_trip_us_min = r->state.last_trip_us;
        pthread_mutex_unlock(&g_stats_lock);

        say("\n  >>> RELAY TRIPPED in %.2f us (sample->breaker, clearing %.0f ms) | PCC=%s EV=%s HOSPITAL=%s | hogs=%" PRIu32 "\n",
            r->state.last_trip_us, r->state.last_clearing_ms, mg_pcc_str(r->state.pcc_breaker),
            mg_load_str(r->state.ev_load), mg_load_str(r->state.critical_load),
            r->state.cpu_hogs);
    } else if (r->event == MG_EVT_RESET && r->state.reclose_count != prev_reclose) {
        say("\n  >>> PCC RE-CLOSED after sync-check (dtheta %.1f deg)\n", r->state.dtheta_deg);
    }
}

/* Send one message; returns 0 on success and fills *reply. */
static int send_msg(grid_telemetry_msg_t *m, grid_relay_reply_t *reply)
{
    int coid = atomic_load(&g_coid);
    if (coid == -1) {
        errno = ENOTCONN;
        return -1;
    }
    m->t_sample_cycles = ClockCycles();         /* stamp as late as possible */
    if (MsgSend(coid, m, sizeof(*m), reply, sizeof(*reply)) == -1) {
        return -1;
    }
    return 0;
}

static int send_command(uint16_t type, grid_relay_reply_t *r)
{
    grid_telemetry_msg_t m;
    memset(&m, 0, sizeof(m));
    m.type    = type;
    m.version = MG_PROTO_VERSION;
    if (send_msg(&m, r) != 0) {
        return -1;
    }
    record_reply(r);
    return 0;
}

/* ------------------------------------------------------------------ */
/* 1 kHz telemetry stream thread (SCHED_FIFO 10)                       */
/* ------------------------------------------------------------------ */
static void *stream_thread(void *arg)
{
    (void)arg;
    pin_to_cpu(g_cfg.cpu, "stream thread");

    const long period_ns = 1000000000L / (long)g_cfg.rate_hz;
    uint32_t seq = 0;
    uint32_t rng = 0x9E3779B9u;
    struct timespec next, now;
    clock_gettime(CLOCK_MONOTONIC, &next);

    while (!g_stop) {
        timespec_add_ns(&next, period_ns);
        int rc;
        do {
            rc = clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &next, NULL);
        } while (rc == EINTR && !g_stop);

        clock_gettime(CLOCK_MONOTONIC, &now);
        if (timespec_diff_ns(&now, &next) > 10 * period_ns) {
            atomic_fetch_add(&g_overruns, 1ul);
            next = now;                         /* re-anchor, don't burst */
        }

        grid_telemetry_msg_t m;
        memset(&m, 0, sizeof(m));
        m.type     = MG_MSG_TELEMETRY;
        m.version  = MG_PROTO_VERSION;
        m.seq      = ++seq;
        m.scenario = atomic_load(&g_scenario);
        m.cpu_hogs = atomic_load(&g_hogs_active);
        m.pv_pct   = (double)atomic_load(&g_pv_permille) / 10.0;
        synth(m.scenario, &rng, &m.frequency_hz, &m.voltage_v, &m.rocof_hz_s);

        grid_relay_reply_t reply;
        if (send_msg(&m, &reply) == 0) {
            atomic_fetch_add(&g_frames_sent, 1ul);
            record_reply(&reply);
        } else {
            int old = atomic_exchange(&g_coid, -1);
            if (old != -1) {
                say("\nsim: relay connection lost (%s) - reconnecting...\n", strerror(errno));
                name_close(old);
            }
            if (connect_relay(1000) != -1) {
                say("sim: reconnected to %s\n", RELAY_CHANNEL_NAME);
            }
        }
    }
    return NULL;
}

static int start_stream(void)
{
    pthread_attr_t attr;
    struct sched_param sp = { .sched_priority = g_cfg.sim_prio };
    pthread_attr_init(&attr);
    pthread_attr_setinheritsched(&attr, PTHREAD_EXPLICIT_SCHED);
    pthread_attr_setschedpolicy(&attr, SCHED_FIFO);
    pthread_attr_setschedparam(&attr, &sp);
    int rc = pthread_create(&g_stream_tid, &attr, stream_thread, NULL);
    pthread_attr_destroy(&attr);
    return rc;
}

/* ------------------------------------------------------------------ */
/* CPU hogs (SCHED_OTHER) - prove the microkernel keeps the relay      */
/* deterministic even with every core saturated                        */
/* ------------------------------------------------------------------ */
static void *hog_thread(void *arg)
{
    (void)arg;
    pin_to_cpu(g_cfg.cpu, "hog");
    volatile double x = 1.0001;
    while (atomic_load_explicit(&g_hogs_run, memory_order_relaxed)) {
        for (int i = 0; i < 100000; i++) {
            x = x * 1.0000001 + 0.0000001;
            if (x > 1e6) x = 1.0001;
        }
    }
    return NULL;
}

static void hogs_start(void)
{
    if (atomic_load(&g_hogs_active) != 0) {
        return;
    }
    atomic_store(&g_hogs_run, true);

    pthread_attr_t attr;
    struct sched_param sp = { .sched_priority = g_cfg.hog_prio };
    pthread_attr_init(&attr);
    pthread_attr_setinheritsched(&attr, PTHREAD_EXPLICIT_SCHED);
    pthread_attr_setschedpolicy(&attr, SCHED_OTHER);
    pthread_attr_setschedparam(&attr, &sp);

    unsigned started = 0;
    for (unsigned i = 0; i < MG_HOG_THREADS; i++) {
        if (pthread_create(&g_hog_tid[i], &attr, hog_thread, NULL) == EOK) {
            started++;
        }
    }
    pthread_attr_destroy(&attr);
    atomic_store(&g_hogs_active, started);
    say("  [hogs] %u x SCHED_OTHER prio %d busy-loop threads started%s\n",
        started, g_cfg.hog_prio, g_cfg.cpu >= 0 ? " (pinned to the relay's core)" : "");
}

static void hogs_stop(void)
{
    unsigned n = atomic_load(&g_hogs_active);
    if (n == 0) {
        return;
    }
    atomic_store(&g_hogs_run, false);
    for (unsigned i = 0; i < n; i++) {
        pthread_join(g_hog_tid[i], NULL);
    }
    atomic_store(&g_hogs_active, 0u);
    say("  [hogs] stopped\n");
}

/* ------------------------------------------------------------------ */
/* Commands                                                            */
/* ------------------------------------------------------------------ */
static void set_scenario(uint32_t s)
{
    atomic_store(&g_scenario, s);
    say("  [scenario] %s\n", mg_scn_str(s));
}

static const char *event_str(uint32_t e)
{
    switch (e) {
    case MG_EVT_WARNING:      return "WARNING";
    case MG_EVT_TRIP:         return "TRIP";
    case MG_EVT_RESET:        return "RECLOSE";
    case MG_EVT_SYNC_STARTED: return "SYNC_STARTED";
    case MG_EVT_LOCKOUT:      return "SYNC_LOCKOUT";
    case MG_EVT_MANUAL_OPEN:  return "MANUAL_OPEN";
    default:                  return "NONE";
    }
}

/* Sync-check & re-close: hold a nominal grid, then engage the synchronizer */
static bool do_reset(bool force_normal)
{
    if (force_normal) {
        set_scenario(SCN_NORMAL);
        unsigned wait_ms = (unsigned)(((MG_RESYNC_FRAMES + 50) * 1000u) / g_cfg.rate_hz);
        say("  [reclose] holding nominal grid for %u ms (stability window)...\n", wait_ms);
        sleep_ms(wait_ms);
    }
    grid_relay_reply_t r;
    if (send_command(MG_MSG_RESET, &r) != 0) {
        say("  [reclose] send failed: %s\n", strerror(errno));
        return false;
    }
    if (r.event == MG_EVT_SYNC_STARTED) {
        say("  [reclose] synchronizer engaged: dtheta=%+.1f deg - PCC closes automatically when "
            "dtheta<%.0f deg, df<%.2f Hz, dV<%.0f V\n",
            r.state.dtheta_deg, MG_SYNC_MAX_DTHETA_DEG, MG_SYNC_MAX_DF_HZ, MG_SYNC_MAX_DV_V);
    } else {
        say("  [reclose] already grid-connected\n");
    }
    return true;
}

static bool do_unsafe(void)
{
    grid_relay_reply_t r;
    if (send_command(MG_MSG_UNSAFE_RECLOSE, &r) != 0) {
        say("  [unsafe] send failed: %s\n", strerror(errno));
        return false;
    }
    if (r.status == MG_ERR_SYNC_CHECK) {
        say("  [unsafe] REFUSED by relay (SYNC LOCKOUT): dtheta=%+.1f deg df=%+.3f Hz dV=%+.1f V\n",
            r.state.dtheta_deg, r.state.frequency_hz - r.state.island_f_hz,
            r.state.voltage_v - r.state.island_v_v);
    } else {
        say("  [unsafe] relay response: %s\n", event_str(r.event));
    }
    return true;
}

static bool do_open(void)
{
    grid_relay_reply_t r;
    if (send_command(MG_MSG_MANUAL_OPEN, &r) != 0) {
        say("  [open] send failed: %s\n", strerror(errno));
        return false;
    }
    say("  [open] %s - PCC=%s\n", event_str(r.event), mg_pcc_str(r.state.pcc_breaker));
    return true;
}

static void show_status(void)
{
    grid_relay_reply_t r;
    bool have;
    pthread_mutex_lock(&g_reply_lock);
    r = g_last_reply;
    have = g_have_reply;
    pthread_mutex_unlock(&g_reply_lock);

    if (!have) {
        say("  (no reply from relay yet)\n");
        return;
    }
    const grid_state_t *s = &r.state;
    say("  +--------------------------------------------------------------+\n"
        "  | f=%7.3f Hz   V=%6.1f V   RoCoF=%+6.2f Hz/s   PV=%5.1f %%     |\n"
        "  | PCC=%-14s EV=%-10s HOSPITAL=%-10s   |\n"
        "  | protection=%-8s sync=%-8s dtheta=%+7.1f deg          |\n"
        "  | trips=%-4" PRIu32 " last trip=%9.2f us  recloses=%-3" PRIu32 " lockouts=%-3" PRIu32 "    |\n"
        "  | IPC sample->reply: last %7.2f  avg %7.2f  max %8.2f us    |\n"
        "  | frames tx=%-10lu rx=%-10" PRIu64 " hogs=%" PRIu32 " overruns=%-6lu   |\n"
        "  +--------------------------------------------------------------+\n",
        s->frequency_hz, s->voltage_v, s->rocof_hz_s, s->pv_pct,
        mg_pcc_str(s->pcc_breaker), mg_load_str(s->ev_load), mg_load_str(s->critical_load),
        mg_prot_str(s->protection), mg_sync_str(s->sync_state), s->dtheta_deg,
        s->trip_count, s->last_trip_us, s->reclose_count, s->lockout_count,
        s->ipc_lat_last_us, s->ipc_lat_avg_us, s->ipc_lat_max_us,
        atomic_load(&g_frames_sent), s->frames_rx, s->cpu_hogs,
        atomic_load(&g_overruns));
}

/* ------------------------------------------------------------------ */
/* Interactive menu                                                    */
/* ------------------------------------------------------------------ */
static void print_menu(void)
{
    say("\n=== Gridsentinel :: fault injector (stream %u Hz) ===\n"
        " 1) Normal operation          50.00 Hz / 230.0 V\n"
        " 2) Cloud-cover solar sag     49.55 Hz / 216.0 V        (alarm)\n"
        " 3) Utility grid blackout     48.40 Hz / 182.0 V, -2.40 Hz/s (instant TRIP)\n"
        " 4) Toggle %d x CPU-hog threads [%s]\n"
        " 5) Sync-check & PCC re-close (synchronizer)\n"
        " 6) Show relay status\n"
        " 7) Unsafe re-close attempt (relay must refuse if out of sync)\n"
        " 8) Over-frequency surge      50.90 Hz             (OF1 TRIP after 2.0 s)\n"
        " 9) Voltage swell             258.0 V = 1.12 pu    (OV1 TRIP after 2.0 s)\n"
        " o) Operator islanding (open PCC)\n"
        " 0) Quit\n"
        "> ",
        g_cfg.rate_hz, MG_HOG_THREADS, atomic_load(&g_hogs_active) ? "ON" : "OFF");
}

static void interactive(void)
{
    char line[64];
    print_menu();
    while (!g_stop && fgets(line, sizeof(line), stdin) != NULL) {
        bool show = false;
        switch (line[0]) {
        case '1': set_scenario(SCN_NORMAL);    show = true; break;
        case '2': set_scenario(SCN_SOLAR_SAG); show = true; break;
        case '3': set_scenario(SCN_BLACKOUT);  show = true; break;
        case '8': set_scenario(SCN_OVERFREQ);  show = true; break;
        case '9': set_scenario(SCN_SWELL);     show = true; break;
        case '4':
            if (atomic_load(&g_hogs_active)) hogs_stop(); else hogs_start();
            break;
        case '5': do_reset(true); break;
        case '6': show_status();  break;
        case '7': do_unsafe();    break;
        case 'o': case 'O': do_open(); break;
        case '0': case 'q': g_stop = 1; break;
        case '\n': break;
        default: say("  unknown choice\n"); break;
        }
        if (!g_stop) {
            if (show) {
                sleep_ms(50);                   /* let the relay react */
                show_status();
            }
            print_menu();
        }
    }
    g_stop = 1;
}

/* ------------------------------------------------------------------ */
/* Remote line protocol (--remote)                                     */
/* ------------------------------------------------------------------ */
static void remote_reply_cmd(const char *cmd, int rc, const grid_relay_reply_t *r)
{
    if (rc != 0) {
        json_line("{\"ok\":false,\"cmd\":\"%s\",\"error\":\"%s\"}", cmd, strerror(errno));
        return;
    }
    json_line("{\"ok\":true,\"cmd\":\"%s\",\"status\":%d,\"event\":\"%s\",\"pcc\":\"%s\","
              "\"sync\":\"%s\",\"dtheta_deg\":%.2f,\"df_hz\":%.4f,\"dv_v\":%.2f,"
              "\"lockout_reason\":%" PRIu32 "}",
              cmd, (int)r->status, event_str(r->event), mg_pcc_str(r->state.pcc_breaker),
              mg_sync_str(r->state.sync_state), r->state.dtheta_deg,
              r->state.frequency_hz - r->state.island_f_hz,
              r->state.voltage_v - r->state.island_v_v, r->state.last_lockout_reason);
}

static void remote(void)
{
    char line[160];
    json_line("{\"ok\":true,\"cmd\":\"hello\",\"proto\":%d,\"rate_hz\":%u}",
              MG_PROTO_VERSION, g_cfg.rate_hz);

    while (!g_stop && fgets(line, sizeof(line), stdin) != NULL) {
        char cmd[16] = "";
        char a1[24] = "", a2[24] = "", a3[24] = "";
        int n = sscanf(line, "%15s %23s %23s %23s", cmd, a1, a2, a3);
        if (n <= 0) {
            continue;
        }
        if (strcmp(cmd, "scenario") == 0 && n >= 2) {
            int s = atoi(a1);
            if (s < SCN_NORMAL || s > SCN_CUSTOM) {
                json_line("{\"ok\":false,\"cmd\":\"scenario\",\"error\":\"range 1..6\"}");
                continue;
            }
            atomic_store(&g_scenario, (unsigned)s);
            json_line("{\"ok\":true,\"cmd\":\"scenario\",\"value\":%d,\"name\":\"%s\"}", s, mg_scn_str((uint32_t)s));
        } else if (strcmp(cmd, "custom") == 0 && n >= 4) {
            double f = strtod(a1, NULL), v = strtod(a2, NULL), r = strtod(a3, NULL);
            if (!(f >= 45.0 && f <= 55.0) || !(v >= 100.0 && v <= 300.0) || !(r >= -10.0 && r <= 10.0)) {
                json_line("{\"ok\":false,\"cmd\":\"custom\",\"error\":\"out of range\"}");
                continue;
            }
            pthread_mutex_lock(&g_custom_lock);
            g_custom_f = f; g_custom_v = v; g_custom_r = r;
            pthread_mutex_unlock(&g_custom_lock);
            atomic_store(&g_scenario, (unsigned)SCN_CUSTOM);
            json_line("{\"ok\":true,\"cmd\":\"custom\",\"f\":%.3f,\"v\":%.2f,\"rocof\":%.3f}", f, v, r);
        } else if (strcmp(cmd, "pv") == 0 && n >= 2) {
            double p = strtod(a1, NULL);
            if (!(p >= 0.0 && p <= 100.0)) {
                json_line("{\"ok\":false,\"cmd\":\"pv\",\"error\":\"range 0..100\"}");
                continue;
            }
            atomic_store(&g_pv_permille, (unsigned)lround(p * 10.0));
            json_line("{\"ok\":true,\"cmd\":\"pv\",\"value\":%.1f}", p);
        } else if (strcmp(cmd, "hogs") == 0 && n >= 2) {
            if (strcmp(a1, "on") == 0) hogs_start(); else hogs_stop();
            json_line("{\"ok\":true,\"cmd\":\"hogs\",\"active\":%u}", atomic_load(&g_hogs_active));
        } else if (strcmp(cmd, "reclose") == 0) {
            grid_relay_reply_t r;
            int rc = send_command(MG_MSG_RESET, &r);
            remote_reply_cmd("reclose", rc, &r);
        } else if (strcmp(cmd, "unsafe") == 0) {
            grid_relay_reply_t r;
            int rc = send_command(MG_MSG_UNSAFE_RECLOSE, &r);
            remote_reply_cmd("unsafe", rc, &r);
        } else if (strcmp(cmd, "open") == 0) {
            grid_relay_reply_t r;
            int rc = send_command(MG_MSG_MANUAL_OPEN, &r);
            remote_reply_cmd("open", rc, &r);
        } else if (strcmp(cmd, "status") == 0 || strcmp(cmd, "ping") == 0) {
            json_line("{\"ok\":true,\"cmd\":\"%s\",\"scenario\":%u,\"pv_pct\":%.1f,\"hogs\":%u,"
                      "\"frames\":%lu,\"overruns\":%lu,\"connected\":%s}",
                      cmd, atomic_load(&g_scenario), (double)atomic_load(&g_pv_permille) / 10.0,
                      atomic_load(&g_hogs_active), atomic_load(&g_frames_sent),
                      atomic_load(&g_overruns), atomic_load(&g_coid) != -1 ? "true" : "false");
        } else if (strcmp(cmd, "quit") == 0) {
            json_line("{\"ok\":true,\"cmd\":\"quit\"}");
            break;
        } else {
            json_line("{\"ok\":false,\"cmd\":\"%s\",\"error\":\"unknown command\"}", cmd);
        }
    }
    g_stop = 1;                                 /* stdin closed: SSH session ended */
}

/* ------------------------------------------------------------------ */
/* Automated continuous demo (--stream)                                */
/* ------------------------------------------------------------------ */
static void automated(void)
{
    if (g_cfg.fixed_scenario) {
        set_scenario((uint32_t)g_cfg.fixed_scenario);
        say("  holding scenario forever - Ctrl+C to stop\n");
        while (!g_stop) {
            sleep_ms(1000);
        }
        return;
    }

    static const struct { uint32_t scn; unsigned ms; const char *label; } phases[] = {
        { SCN_NORMAL,    5000, "nominal grid"                  },
        { SCN_SOLAR_SAG, 4000, "cloud cover: PV sag (alarm)"   },
        { SCN_BLACKOUT,  3000, "utility blackout (expect TRIP)"},
        { SCN_NORMAL,    2000, "utility restored"              },
    };

    for (unsigned cycle = 1; !g_stop && (g_cfg.cycles == 0 || cycle <= g_cfg.cycles); cycle++) {
        say("\n--- automated cycle %u ---\n", cycle);
        for (size_t p = 0; p < sizeof(phases) / sizeof(phases[0]) && !g_stop; p++) {
            say("  [phase] %s (%u ms)\n", phases[p].label, phases[p].ms);
            atomic_store(&g_scenario, phases[p].scn);
            sleep_ms(phases[p].ms);
        }
        if (!g_stop) {
            do_reset(true);
            sleep_ms(4000);                     /* synchronizer closes the PCC */
            show_status();
        }
    }
}

static void print_summary(void)
{
    pthread_mutex_lock(&g_stats_lock);
    unsigned n = g_trips_seen;
    double avg = n ? g_trip_us_sum / n : 0.0;
    double mn = n ? g_trip_us_min : 0.0;
    double mx = g_trip_us_max;
    pthread_mutex_unlock(&g_stats_lock);

    say("\n=== summary: frames=%lu overruns=%lu trips=%u  trip latency min/avg/max = %.2f / %.2f / %.2f us ===\n",
        atomic_load(&g_frames_sent), atomic_load(&g_overruns), n, mn, avg, mx);
}

static void usage(const char *prog)
{
    fprintf(stderr,
        "usage: %s [--stream [--scenario 1..5] [--cycles N] | --remote] [--hogs]\n"
        "          [--rate HZ] [--cpu N] [--hog-prio P]\n", prog);
}

static bool parse_args(int argc, char *argv[])
{
    for (int i = 1; i < argc; i++) {
        const char *a = argv[i];
        const char *val = (i + 1 < argc) ? argv[i + 1] : NULL;
        if (strcmp(a, "--stream") == 0) {
            g_cfg.stream = true;
        } else if (strcmp(a, "--remote") == 0) {
            g_cfg.remote = true;
        } else if (strcmp(a, "--hogs") == 0) {
            g_cfg.hogs_at_start = true;
        } else if (strcmp(a, "--scenario") == 0 && val) {
            g_cfg.fixed_scenario = atoi(val); i++;
        } else if (strcmp(a, "--cycles") == 0 && val) {
            g_cfg.cycles = (unsigned)atoi(val); i++;
        } else if (strcmp(a, "--rate") == 0 && val) {
            g_cfg.rate_hz = (unsigned)atoi(val); i++;
        } else if (strcmp(a, "--cpu") == 0 && val) {
            g_cfg.cpu = atoi(val); i++;
        } else if (strcmp(a, "--hog-prio") == 0 && val) {
            g_cfg.hog_prio = atoi(val); i++;
        } else if (strcmp(a, "--sim-prio") == 0 && val) {
            g_cfg.sim_prio = atoi(val); i++;
        } else {
            return false;
        }
    }
    return !(g_cfg.stream && g_cfg.remote) &&
           g_cfg.rate_hz >= 10 && g_cfg.rate_hz <= 5000 &&
           g_cfg.fixed_scenario >= 0 && g_cfg.fixed_scenario <= 5 &&
           g_cfg.cpu <= 31 && g_cfg.hog_prio >= 1 && g_cfg.hog_prio <= 29 &&
           g_cfg.sim_prio >= 1 && g_cfg.sim_prio <= 29;
}

/* ------------------------------------------------------------------ */
/* main                                                                */
/* ------------------------------------------------------------------ */
int main(int argc, char *argv[])
{
    if (!parse_args(argc, argv)) {
        usage(argv[0]);
        return EXIT_FAILURE;
    }

    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = on_signal;
    sigemptyset(&sa.sa_mask);
    sigaction(SIGINT, &sa, NULL);
    sigaction(SIGTERM, &sa, NULL);
    sigaction(SIGHUP, &sa, NULL);
    signal(SIGPIPE, SIG_IGN);

    g_cycles_per_us = (double)SYSPAGE_ENTRY(qtime)->cycles_per_sec / 1.0e6;

    say("sim: connecting to %s ...\n", RELAY_CHANNEL_NAME);
    if (connect_relay(5000) == -1) {
        if (g_cfg.remote) {
            json_line("{\"ok\":false,\"cmd\":\"hello\",\"error\":\"name_open(%s): %s - is protection_relay running?\"}",
                      RELAY_CHANNEL_NAME, strerror(errno));
        }
        say("sim: name_open(%s): %s - is protection_relay running?\n",
            RELAY_CHANNEL_NAME, strerror(errno));
        return EXIT_FAILURE;
    }
    say("sim: connected (coid %d), ClockCycles %.1f MHz\n",
        atomic_load(&g_coid), g_cycles_per_us);

    int rc = start_stream();
    if (rc != EOK) {
        say("sim: stream thread (SCHED_FIFO %d): %s (run as root)\n",
            MG_SIM_PRIORITY, strerror(rc));
        return EXIT_FAILURE;
    }

    if (g_cfg.hogs_at_start) {
        hogs_start();
    }

    if (g_cfg.remote) {
        remote();
    } else if (g_cfg.stream) {
        automated();
    } else {
        interactive();
    }

    g_stop = 1;
    pthread_join(g_stream_tid, NULL);
    hogs_stop();
    print_summary();

    int coid = atomic_exchange(&g_coid, -1);
    if (coid != -1) {
        name_close(coid);
    }
    return EXIT_SUCCESS;
}
