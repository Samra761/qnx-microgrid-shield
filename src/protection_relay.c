/*
 * protection_relay.c - Hard real-time microgrid islanding relay
 *
 * Copyright (c) 2026 Gridsentinel contributors
 * SPDX-License-Identifier: MIT
 *
 * Emulates the point-of-common-coupling (PCC) protection relay of a hospital
 * microgrid:
 *
 *   - Runs SCHED_FIFO at priority 30, memory locked, optionally CPU-pinned.
 *   - Owns the named channel "microgrid_relay" (name_attach on a channel
 *     created with _NTO_CHF_FIXED_PRIORITY, so a priority-10 sender can never
 *     drag the relay down to 10) and blocks in MsgReceive() for 1 kHz frames.
 *   - Protection stages (IEEE 1547-inspired, see microgrid.h):
 *       instantaneous: UF_FAST f<49.20 Hz, UV_FAST V<205 V, |RoCoF|>1.50 Hz/s
 *       definite-time: UF1, OF1, OF2, OV1, OV2 with ClockCycles() timers
 *     On trip:
 *       -> open the PCC breaker (OPEN_ISLANDED)
 *       -> shed the non-critical EV charger bank (SHED)
 *       -> keep the hospital critical bus energised (ENERGIZED)
 *       -> timestamp with ClockCycles(), compute trip latency in microseconds
 *       -> MsgReply() the sender immediately, then publish to /dev/microgrid
 *   - While islanded, models the grid-forming PV+BESS bus and the phase slip
 *     across the open PCC. "Sync-check & re-close" engages a synchronizer that
 *     steers the island until dtheta < 5 deg, df < 0.05 Hz, dV < 3 V; an
 *     "unsafe re-close" is checked once and refused (lockout) if any fails.
 *   - TimerTimeout() watchdog flags loss of telemetry after 100 ms.
 *   - Console logging is done by a low-priority thread fed through a
 *     lock-free ring, so the RT thread never blocks on terminal I/O.
 *
 * Usage: protection_relay [-p prio] [-c cpu] [-n confirm_frames] [-q]
 */
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <math.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include <sys/mman.h>
#include <sys/neutrino.h>
#include <sys/syspage.h>
#include <sys/dispatch.h>

#include "microgrid.h"

/* ------------------------------------------------------------------ */
/* Receive buffer: everything that can arrive on the named channel     */
/* ------------------------------------------------------------------ */
typedef union {
    uint16_t             type;
    struct _pulse        pulse;
    grid_telemetry_msg_t tel;
} relay_msg_t;

/* ------------------------------------------------------------------ */
/* Definite-time stage table                                           */
/* ------------------------------------------------------------------ */
typedef struct {
    unsigned stage;
    double   clear_ms;
} delayed_stage_t;

static const delayed_stage_t g_delayed[] = {
    { MG_STG_UF1, MG_UF1_MS },
    { MG_STG_OF1, MG_OF1_MS },
    { MG_STG_OF2, MG_OF2_MS },
    { MG_STG_OV1, MG_OV1_MS },
    { MG_STG_OV2, MG_OV2_MS },
};
#define N_DELAYED (sizeof(g_delayed) / sizeof(g_delayed[0]))

/* ------------------------------------------------------------------ */
/* Lock-free single-producer/single-consumer log ring                  */
/* ------------------------------------------------------------------ */
enum {
    LOG_TRIP = 1,
    LOG_WARN,
    LOG_SYNC_START,
    LOG_RECLOSE,
    LOG_LOCKOUT,
    LOG_MANUAL_OPEN,
    LOG_COMMS_LOSS,
    LOG_COMMS_RESTORED,
    LOG_DEV_ONLINE,
    LOG_DEV_OFFLINE
};

typedef struct {
    uint32_t kind;
    uint32_t seq;
    uint32_t cause;
    uint32_t trip_count;
    uint32_t hogs;
    uint32_t reasons;
    double   f, v, rocof;
    double   trip_us, decision_us, clearing_ms;
    double   dtheta, df, dv;
} log_evt_t;

#define LOG_RING_LEN 64u
static log_evt_t     g_log_ring[LOG_RING_LEN];
static atomic_uint   g_log_head;            /* written by RT thread  */
static atomic_uint   g_log_tail;            /* written by log thread */
static atomic_uint   g_log_dropped;

/* ------------------------------------------------------------------ */
/* Relay state                                                         */
/* ------------------------------------------------------------------ */
static grid_state_t  g_state;
static double        g_cycles_per_us;
static int           g_dev_fd = -1;
static uint64_t      g_next_dev_retry_ns;
static uint32_t      g_consec_fault;
static uint32_t      g_consec_healthy;
static uint32_t      g_confirm_frames = 1;
static uint64_t      g_pickup_start[MG_NUM_STAGES];  /* ClockCycles, 0 = idle */
static uint64_t      g_prev_sample_cycles;
static double        g_island_df;        /* d(island_f)/dt state, Hz/s */
static double        g_island_dv;        /* d(island_v)/dt state, V/s  */
static bool          g_quiet;
static int g_use_other = 0;   /* 1 = baseline: relay runs at SCHED_OTHER */
static volatile sig_atomic_t g_stop;

/* ------------------------------------------------------------------ */
/* Time helpers                                                        */
/* ------------------------------------------------------------------ */
static uint64_t mono_ns(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000000ull + (uint64_t)ts.tv_nsec;
}

static inline double cycles_to_us(uint64_t cycles)
{
    return (double)cycles / g_cycles_per_us;
}

/*
 * Latency between a ClockCycles() stamp taken in the sender and "now" in the
 * relay. Returns a negative value when the stamp is unusable (e.g. the two
 * threads ran on CPUs whose TSCs are not synchronised under the hypervisor).
 */
static double sample_age_us(uint64_t t_sample, uint64_t t_now)
{
    if (t_sample == 0 || t_sample > t_now) {
        return -1.0;
    }
    double us = cycles_to_us(t_now - t_sample);
    return (us > 1.0e6) ? -1.0 : us;
}

static double wrap_deg(double d)
{
    while (d > 180.0)   d -= 360.0;
    while (d <= -180.0) d += 360.0;
    return d;
}

static double clampd(double x, double lo, double hi)
{
    return (x < lo) ? lo : (x > hi) ? hi : x;
}

static void on_signal(int signo)
{
    (void)signo;
    g_stop = 1;
}

/* ------------------------------------------------------------------ */
/* Logging (RT side never blocks)                                      */
/* ------------------------------------------------------------------ */
static void log_push(const log_evt_t *e)
{
    unsigned h = atomic_load_explicit(&g_log_head, memory_order_relaxed);
    unsigned t = atomic_load_explicit(&g_log_tail, memory_order_acquire);
    if (h - t >= LOG_RING_LEN) {
        atomic_fetch_add_explicit(&g_log_dropped, 1u, memory_order_relaxed);
        return;
    }
    g_log_ring[h % LOG_RING_LEN] = *e;
    atomic_store_explicit(&g_log_head, h + 1u, memory_order_release);
}

static void cause_str(uint32_t cause, char *out, size_t cap)
{
    out[0] = '\0';
    for (unsigned s = 0; s < MG_NUM_STAGES; s++) {
        if (cause & MG_CAUSE_BIT(s)) {
            size_t len = strlen(out);
            snprintf(out + len, cap - len, "%s%s", len ? "+" : "", mg_stage_str(s));
        }
    }
}

static void reasons_str(uint32_t r, char *out, size_t cap)
{
    snprintf(out, cap, "%s%s%s%s",
             (r & MG_LOCK_GRID_UNSTABLE) ? "GRID_UNSTABLE " : "",
             (r & MG_LOCK_DTHETA) ? "DTHETA " : "",
             (r & MG_LOCK_DF) ? "DF " : "",
             (r & MG_LOCK_DV) ? "DV " : "");
}

static void log_print(const log_evt_t *e)
{
    char buf[96];

    switch (e->kind) {
    case LOG_TRIP:
        cause_str(e->cause, buf, sizeof(buf));
        printf("\n[TRIP #%" PRIu32 "] seq=%" PRIu32 " stage=%s (clearing %.1f ms)\n"
               "   f=%.3f Hz  V=%.1f V  RoCoF=%+.2f Hz/s  (cpu_hogs=%" PRIu32 ")\n"
               "   PCC breaker  -> OPEN_ISLANDED\n"
               "   EV chargers  -> SHED\n"
               "   Hospital bus -> ENERGIZED (PV + BESS grid-forming)\n"
               "   sample->trip latency: %.2f us   (decision path %.2f us)\n\n",
               e->trip_count, e->seq, buf, e->clearing_ms,
               e->f, e->v, e->rocof, e->hogs, e->trip_us, e->decision_us);
        break;
    case LOG_WARN:
        if (!g_quiet) {
            printf("[WARN ] seq=%" PRIu32 " f=%.3f Hz V=%.1f V RoCoF=%+.2f Hz/s - alarm band / pickup\n",
                   e->seq, e->f, e->v, e->rocof);
        }
        break;
    case LOG_SYNC_START:
        printf("[SYNC ] synchronizer engaged: dtheta=%+.1f deg df=%+.3f Hz dV=%+.1f V\n",
               e->dtheta, e->df, e->dv);
        break;
    case LOG_RECLOSE:
        printf("[CLOSE] sync-check passed (dtheta=%+.2f deg df=%+.3f Hz dV=%+.2f V): PCC re-closed, EV bank restored\n",
               e->dtheta, e->df, e->dv);
        break;
    case LOG_LOCKOUT:
        reasons_str(e->reasons, buf, sizeof(buf));
        printf("[LOCK ] re-close REFUSED: %s(dtheta=%+.1f deg df=%+.3f Hz dV=%+.1f V)\n",
               buf, e->dtheta, e->df, e->dv);
        break;
    case LOG_MANUAL_OPEN:
        printf("[OPEN ] operator islanding: PCC opened, EV bank shed\n");
        break;
    case LOG_COMMS_LOSS:
        printf("[WDOG ] no telemetry for %d ms - COMMS_LOSS flagged (breaker state held)\n",
               MG_RELAY_WATCHDOG_MS);
        break;
    case LOG_COMMS_RESTORED:
        printf("[WDOG ] telemetry restored at seq=%" PRIu32 "\n", e->seq);
        break;
    case LOG_DEV_ONLINE:
        printf("[DEV  ] publishing state to %s\n", DEV_NODE_PATH);
        break;
    case LOG_DEV_OFFLINE:
        printf("[DEV  ] %s unavailable - start grid_resmgr (will retry every 1 s)\n", DEV_NODE_PATH);
        break;
    default:
        break;
    }
    fflush(stdout);
}

static void *log_thread(void *arg)
{
    (void)arg;
    const struct timespec nap = { 0, 5 * 1000 * 1000 };    /* 5 ms */
    unsigned last_dropped = 0;

    while (!g_stop) {
        unsigned t = atomic_load_explicit(&g_log_tail, memory_order_relaxed);
        unsigned h = atomic_load_explicit(&g_log_head, memory_order_acquire);
        while (t != h) {
            log_evt_t e = g_log_ring[t % LOG_RING_LEN];
            t++;
            atomic_store_explicit(&g_log_tail, t, memory_order_release);
            log_print(&e);
        }
        unsigned d = atomic_load_explicit(&g_log_dropped, memory_order_relaxed);
        if (d != last_dropped) {
            printf("[LOG  ] %u log events dropped (ring full)\n", d - last_dropped);
            last_dropped = d;
        }
        nanosleep(&nap, NULL);
    }
    return NULL;
}

/* ------------------------------------------------------------------ */
/* /dev/microgrid publishing (outside the trip-critical path)          */
/* ------------------------------------------------------------------ */
static void publish_state(void)
{
    uint64_t now = mono_ns();
    g_state.t_mono_ns = now;

    if (g_dev_fd < 0) {
        if (now < g_next_dev_retry_ns) {
            return;
        }
        g_dev_fd = open(DEV_NODE_PATH, O_WRONLY);
        if (g_dev_fd < 0) {
            if (g_next_dev_retry_ns == 0) {
                log_evt_t e = { .kind = LOG_DEV_OFFLINE };
                log_push(&e);
            }
            g_next_dev_retry_ns = now + 1000000000ull;
            return;
        }
        log_evt_t e = { .kind = LOG_DEV_ONLINE };
        log_push(&e);
    }

    ssize_t n = write(g_dev_fd, &g_state, sizeof(g_state));
    if (n != (ssize_t)sizeof(g_state)) {
        close(g_dev_fd);
        g_dev_fd = -1;
        g_next_dev_retry_ns = now + 1000000000ull;
        log_evt_t e = { .kind = LOG_DEV_OFFLINE };
        log_push(&e);
    }
}

/* ------------------------------------------------------------------ */
/* Protection logic                                                    */
/* ------------------------------------------------------------------ */
static uint32_t eval_instantaneous(const grid_telemetry_msg_t *m)
{
    uint32_t cause = MG_CAUSE_NONE;
    if (m->frequency_hz < MG_TRIP_UNDERFREQ_HZ)   cause |= MG_CAUSE_BIT(MG_STG_UF_FAST);
    if (m->voltage_v    < MG_TRIP_UNDERVOLT_V)    cause |= MG_CAUSE_BIT(MG_STG_UV_FAST);
    if (fabs(m->rocof_hz_s) > MG_TRIP_ROCOF_HZ_S) cause |= MG_CAUSE_BIT(MG_STG_ROCOF);
    return cause;
}

static bool delayed_pickup(unsigned stage, const grid_telemetry_msg_t *m)
{
    switch (stage) {
    case MG_STG_UF1: return m->frequency_hz < MG_UF1_HZ;
    case MG_STG_OF1: return m->frequency_hz > MG_OF1_HZ;
    case MG_STG_OF2: return m->frequency_hz > MG_OF2_HZ;
    case MG_STG_OV1: return m->voltage_v    > MG_OV1_V;
    case MG_STG_OV2: return m->voltage_v    > MG_OV2_V;
    default:         return false;
    }
}

/* Runs the definite-time timers; returns causes whose clearing time expired. */
static uint32_t eval_delayed(const grid_telemetry_msg_t *m, uint64_t now, double *clearing_ms)
{
    uint32_t cause = MG_CAUSE_NONE;
    uint32_t mask  = 0;
    *clearing_ms = 0.0;

    for (size_t i = 0; i < N_DELAYED; i++) {
        unsigned s = g_delayed[i].stage;
        if (!delayed_pickup(s, m)) {
            g_pickup_start[s] = 0;
            g_state.pickup_progress[s] = 0.0f;
            continue;
        }
        if (g_pickup_start[s] == 0) {
            g_pickup_start[s] = now;
        }
        double elapsed_ms = cycles_to_us(now - g_pickup_start[s]) / 1000.0;
        double progress = elapsed_ms / g_delayed[i].clear_ms;
        g_state.pickup_progress[s] = (float)((progress > 1.0) ? 1.0 : progress);
        mask |= MG_CAUSE_BIT(s);
        if (elapsed_ms >= g_delayed[i].clear_ms) {
            cause |= MG_CAUSE_BIT(s);
            if (elapsed_ms > *clearing_ms) {
                *clearing_ms = elapsed_ms;
            }
        }
    }
    g_state.pickup_mask = mask;
    return cause;
}

static void clear_pickups(void)
{
    memset(g_pickup_start, 0, sizeof(g_pickup_start));
    memset(g_state.pickup_progress, 0, sizeof(g_state.pickup_progress));
    g_state.pickup_mask = 0;
}

static bool eval_warn(const grid_telemetry_msg_t *m)
{
    return m->frequency_hz < MG_WARN_UNDERFREQ_HZ ||
           m->frequency_hz > MG_WARN_OVERFREQ_HZ  ||
           m->voltage_v    < MG_WARN_UNDERVOLT_V  ||
           m->voltage_v    > MG_WARN_OVERVOLT_V   ||
           fabs(m->rocof_hz_s) > MG_WARN_ROCOF_HZ_S;
}

/* Utility considered stable enough to reconnect to (inside the alarm band) */
static bool eval_utility_stable(const grid_telemetry_msg_t *m)
{
    return !eval_warn(m);
}

/*
 * Breaker actuation. On real hardware this is where the trip-coil digital
 * outputs are driven (e.g. out32() on a port obtained with mmap_device_io(),
 * or a write() to a GPIO resource manager). The ordering matters: open the
 * utility tie first, then shed the non-critical load so the islanded
 * generation (PV + battery) can carry the hospital bus.
 */
static inline void actuate_island(uint32_t prot)
{
    g_state.pcc_breaker   = PCC_OPEN_ISLANDED;
    g_state.ev_load       = LOAD_SHED;
    g_state.critical_load = LOAD_ENERGIZED;
    g_state.protection    = prot;
    g_state.sync_state    = SYNC_WAITING;
}

static inline void actuate_reclose(void)
{
    g_state.pcc_breaker   = PCC_CLOSED;
    g_state.ev_load       = LOAD_ENERGIZED;
    g_state.critical_load = LOAD_ENERGIZED;
    g_state.protection    = PROT_NORMAL;
    g_state.sync_state    = SYNC_IDLE;
}

/*
 * Island the bus. The grid-forming inverter starts from the bus state at the
 * instant the PCC opened (i.e. the faulted utility values) and pulls it back
 * to 230 V / 50 Hz in advance_island(). Initial phase offset seeded by seq.
 */
static void start_island_model(uint32_t seq)
{
    g_state.island_f_hz = clampd(g_state.frequency_hz, 45.0, 55.0);
    g_state.island_v_v  = clampd(g_state.voltage_v, 0.0, 300.0);
    g_state.island_rocof_hz_s = 0.0f;
    g_island_df = 0.0;
    g_island_dv = 0.0;
    g_state.dtheta_deg  = wrap_deg((double)((seq * 2654435761u) % 360u));
}

static uint32_t sync_reasons(void)
{
    uint32_t r = 0;
    if (g_consec_healthy < MG_RESYNC_FRAMES) r |= MG_LOCK_GRID_UNSTABLE;
    if (fabs(g_state.dtheta_deg) >= MG_SYNC_MAX_DTHETA_DEG) r |= MG_LOCK_DTHETA;
    if (fabs(g_state.frequency_hz - g_state.island_f_hz) >= MG_SYNC_MAX_DF_HZ) r |= MG_LOCK_DF;
    if (fabs(g_state.voltage_v - g_state.island_v_v) >= MG_SYNC_MAX_DV_V) r |= MG_LOCK_DV;
    return r;
}

static void log_sync(uint32_t kind, uint32_t reasons)
{
    log_evt_t e = {
        .kind = kind, .reasons = reasons,
        .dtheta = g_state.dtheta_deg,
        .df = g_state.frequency_hz - g_state.island_f_hz,
        .dv = g_state.voltage_v - g_state.island_v_v
    };
    log_push(&e);
}

static void do_reclose(void)
{
    actuate_reclose();
    g_state.reclose_count++;
    g_state.ipc_lat_max_us = 0.0;                   /* new measurement epoch */
    g_consec_fault = 0;
    clear_pickups();
}

/* Grid-forming island + synchronizer, advanced by dt seconds per frame. */
static bool advance_island(double dt)
{
    if (g_state.pcc_breaker == PCC_CLOSED) {
        g_state.island_f_hz = g_state.frequency_hz;
        g_state.island_v_v  = g_state.voltage_v;
        g_state.island_rocof_hz_s = (float)g_state.rocof_hz_s;
        g_island_df = 0.0;
        g_island_dv = 0.0;
        g_state.dtheta_deg  = 0.0;
        return false;
    }

    double f_prev = g_state.island_f_hz;
    double ks = clampd(dt * 20.0, 0.0, 1.0);       /* governor response, ~50 ms  */
    bool steer = g_state.sync_state == SYNC_SYNCING && g_consec_healthy >= MG_RESYNC_FRAMES;

    if (steer) {
        /* f_island = f_grid + Kp * dtheta/360 drives dtheta exponentially to 0 */
        double target_f = g_state.frequency_hz + MG_SYNC_KP * g_state.dtheta_deg / 360.0;
        g_state.island_f_hz += (clampd(target_f, MG_ISLAND_F_MIN, MG_ISLAND_F_MAX) - g_state.island_f_hz) * ks;
        g_state.island_v_v  += (clampd(g_state.voltage_v, MG_ISLAND_V_MIN, MG_ISLAND_V_MAX) - g_state.island_v_v) * ks;
        g_island_df = 0.0;
        g_island_dv = 0.0;
    } else {
        /* V/f grid-forming: damped 2nd-order recovery to nominal (~50 ms),
         * integrated in <= 1 ms sub-steps (semi-implicit Euler). */
        const double wn = MG_ISLAND_WN, z = MG_ISLAND_ZETA;
        double left = dt;
        while (left > 1e-9) {
            double h = left > 0.001 ? 0.001 : left;
            g_island_df += (-2.0 * z * wn * g_island_df - wn * wn * (g_state.island_f_hz - MG_NOMINAL_HZ)) * h;
            g_island_dv += (-2.0 * z * wn * g_island_dv - wn * wn * (g_state.island_v_v - MG_NOMINAL_V)) * h;
            g_state.island_f_hz += g_island_df * h;
            g_state.island_v_v  += g_island_dv * h;
            left -= h;
        }
    }
    if (dt > 0.0) {
        double slope = (g_state.island_f_hz - f_prev) / dt;
        double a = clampd(dt / 0.005, 0.0, 1.0);    /* 5 ms RoCoF filter */
        g_state.island_rocof_hz_s += (float)((slope - g_state.island_rocof_hz_s) * a);
    }
    g_state.dtheta_deg = wrap_deg(g_state.dtheta_deg +
                                  360.0 * (g_state.frequency_hz - g_state.island_f_hz) * dt);

    /* Automatic close: sync-check passes AND phase is inside the close window */
    if (g_state.sync_state == SYNC_SYNCING && sync_reasons() == 0 &&
        fabs(g_state.dtheta_deg) < MG_SYNC_CLOSE_DEG) {
        log_sync(LOG_RECLOSE, 0);
        do_reclose();
        return true;
    }
    return false;
}

static void update_ipc_stats(double lat_us)
{
    if (lat_us < 0.0) {
        return;
    }
    g_state.ipc_lat_last_us = lat_us;
    if (g_state.ipc_lat_avg_us <= 0.0) {
        g_state.ipc_lat_avg_us = lat_us;
    } else {
        g_state.ipc_lat_avg_us += (lat_us - g_state.ipc_lat_avg_us) / 64.0;
    }
    if (lat_us > g_state.ipc_lat_max_us) {
        g_state.ipc_lat_max_us = lat_us;
    }
    unsigned b = mg_lat_bucket(lat_us);
    if (g_state.lat_hist[b] < UINT32_MAX) {
        g_state.lat_hist[b]++;
    }
}

static void reply_state(int rcvid, int32_t status, uint32_t event)
{
    grid_relay_reply_t r;
    r.status = status;
    r.event  = event;
    r.state  = g_state;
    MsgReply(rcvid, EOK, &r, sizeof(r));
}

static void handle_telemetry(int rcvid, const grid_telemetry_msg_t *m, uint64_t t_rx)
{
    uint32_t prev_prot = g_state.protection;
    uint32_t event = MG_EVT_NONE;

    /* frame interval for the island model (fallback: nominal rate) */
    double dt = 1.0 / MG_TELEMETRY_RATE_HZ;
    if (g_prev_sample_cycles && m->t_sample_cycles > g_prev_sample_cycles) {
        double d = cycles_to_us(m->t_sample_cycles - g_prev_sample_cycles) / 1e6;
        if (d > 0.0 && d < 0.1) {
            dt = d;
        }
    }
    g_prev_sample_cycles = m->t_sample_cycles;

    g_state.seq          = m->seq;
    g_state.scenario     = m->scenario;
    g_state.frequency_hz = m->frequency_hz;
    g_state.voltage_v    = m->voltage_v;
    g_state.rocof_hz_s   = m->rocof_hz_s;
    g_state.pv_pct       = m->pv_pct;
    g_state.cpu_hogs     = m->cpu_hogs;
    g_state.frames_rx++;

    if (g_state.flags & MG_FLAG_COMMS_LOSS) {
        g_state.flags &= ~MG_FLAG_COMMS_LOSS;
        log_evt_t e = { .kind = LOG_COMMS_RESTORED, .seq = m->seq };
        log_push(&e);
    }

    /* --- protection (only while grid-tied) ------------------------- */
    if (g_state.pcc_breaker == PCC_CLOSED) {
        uint32_t inst = eval_instantaneous(m);
        g_consec_fault = inst ? g_consec_fault + 1u : 0u;
        if (g_consec_fault < g_confirm_frames) {
            inst = MG_CAUSE_NONE;
        }
        double clearing_ms;
        uint32_t timed = eval_delayed(m, t_rx, &clearing_ms);
        uint32_t cause = inst | timed;

        if (cause) {
            actuate_island(PROT_TRIPPED);
            uint64_t t_act = ClockCycles();             /* breaker commanded */

            double decision_us = cycles_to_us(t_act - t_rx);
            double trip_us     = sample_age_us(m->t_sample_cycles, t_act);
            if (trip_us < 0.0) {
                trip_us = decision_us;                  /* stamp unusable */
            }
            g_state.trip_count++;
            g_state.last_trip_cause  = cause;
            g_state.last_trip_us     = trip_us;
            g_state.last_decision_us = decision_us;
            g_state.last_clearing_ms = inst ? 0.0 : clearing_ms;
            g_state.last_trip_t_ns   = mono_ns();
            clear_pickups();
            start_island_model(m->seq);
            event = MG_EVT_TRIP;
        } else {
            bool warn = eval_warn(m) || g_state.pickup_mask != 0;
            g_state.protection = warn ? PROT_WARNING : PROT_NORMAL;
            if (warn && prev_prot != PROT_WARNING) {
                event = MG_EVT_WARNING;
            }
        }
    }

    /* --- utility stability window + island/synchronizer ----------- */
    g_consec_healthy = eval_utility_stable(m) ? g_consec_healthy + 1u : 0u;
    if (g_consec_healthy >= MG_RESYNC_FRAMES) {
        g_state.flags |= MG_FLAG_SYNC_OK;
    } else {
        g_state.flags &= ~MG_FLAG_SYNC_OK;
    }
    if (event != MG_EVT_TRIP && advance_island(dt)) {
        event = MG_EVT_RESET;
    }

    /* --- determinism statistics, then unblock the sender ---------- */
    update_ipc_stats(sample_age_us(m->t_sample_cycles, ClockCycles()));
    reply_state(rcvid, MG_OK, event);

    /* --- non-critical work after the reply ------------------------ */
    if (event != MG_EVT_NONE || (g_state.frames_rx % MG_PUBLISH_EVERY_N) == 0) {
        publish_state();
    }
    if (event == MG_EVT_TRIP) {
        log_evt_t e = {
            .kind = LOG_TRIP, .seq = m->seq, .cause = g_state.last_trip_cause,
            .trip_count = g_state.trip_count, .hogs = m->cpu_hogs,
            .f = m->frequency_hz, .v = m->voltage_v, .rocof = m->rocof_hz_s,
            .trip_us = g_state.last_trip_us, .decision_us = g_state.last_decision_us,
            .clearing_ms = g_state.last_clearing_ms
        };
        log_push(&e);
    } else if (event == MG_EVT_WARNING) {
        log_evt_t e = { .kind = LOG_WARN, .seq = m->seq,
                        .f = m->frequency_hz, .v = m->voltage_v, .rocof = m->rocof_hz_s };
        log_push(&e);
    }
}

/* "Sync-check & re-close": engage the synchronizer, close automatically. */
static void handle_reset(int rcvid)
{
    if (g_state.pcc_breaker == PCC_CLOSED) {
        reply_state(rcvid, MG_OK, MG_EVT_NONE);     /* nothing to do */
        return;
    }
    if (g_state.sync_state != SYNC_SYNCING) {
        g_state.sync_state = SYNC_SYNCING;
        log_sync(LOG_SYNC_START, 0);
    }
    reply_state(rcvid, MG_OK, MG_EVT_SYNC_STARTED);
    publish_state();
}

/* "Unsafe re-close": one-shot sync-check, refuse (lockout) on any failure. */
static void handle_unsafe_reclose(int rcvid)
{
    if (g_state.pcc_breaker == PCC_CLOSED) {
        reply_state(rcvid, MG_OK, MG_EVT_NONE);
        return;
    }
    uint32_t reasons = sync_reasons();
    if (reasons) {
        g_state.lockout_count++;
        g_state.last_lockout_reason = reasons;
        reply_state(rcvid, MG_ERR_SYNC_CHECK, MG_EVT_LOCKOUT);
        publish_state();
        log_sync(LOG_LOCKOUT, reasons);
        return;
    }
    log_sync(LOG_RECLOSE, 0);
    do_reclose();
    reply_state(rcvid, MG_OK, MG_EVT_RESET);
    publish_state();
}

static void handle_manual_open(int rcvid)
{
    if (g_state.pcc_breaker == PCC_OPEN_ISLANDED) {
        reply_state(rcvid, MG_OK, MG_EVT_NONE);
        return;
    }
    actuate_island(PROT_ISLANDED);
    clear_pickups();
    start_island_model(g_state.seq);
    reply_state(rcvid, MG_OK, MG_EVT_MANUAL_OPEN);
    publish_state();
    log_evt_t e = { .kind = LOG_MANUAL_OPEN };
    log_push(&e);
}

static void handle_watchdog(void)
{
    if (g_state.frames_rx > 0 && !(g_state.flags & MG_FLAG_COMMS_LOSS)) {
        g_state.flags |= MG_FLAG_COMMS_LOSS;
        g_consec_healthy = 0;
        g_state.flags &= ~MG_FLAG_SYNC_OK;
        log_evt_t e = { .kind = LOG_COMMS_LOSS };
        log_push(&e);
    }
    publish_state();                                /* heartbeat */
}

/* ------------------------------------------------------------------ */
/* Real-time setup                                                     */
/* ------------------------------------------------------------------ */
static int setup_realtime(int prio, int cpu)
{
    if (mlockall(MCL_CURRENT | MCL_FUTURE) != 0) {
        fprintf(stderr, "relay: warning: mlockall: %s\n", strerror(errno));
    }

    if (cpu >= 0) {
        uintptr_t mask = (uintptr_t)1u << cpu;
        if (ThreadCtl(_NTO_TCTL_RUNMASK, (void *)mask) == -1) {
            fprintf(stderr, "relay: warning: runmask cpu %d: %s\n", cpu, strerror(errno));
        }
    }

    struct sched_param sp;
    memset(&sp, 0, sizeof(sp));
    sp.sched_priority = prio;
    int rc = pthread_setschedparam(pthread_self(), g_use_other ? SCHED_OTHER : SCHED_FIFO, &sp);
    if (rc != EOK) {
        fprintf(stderr, "relay: pthread_setschedparam(SCHED_FIFO,%d): %s (run as root)\n",
                prio, strerror(rc));
        return -1;
    }

    int policy;
    if (pthread_getschedparam(pthread_self(), &policy, &sp) == EOK) {
        printf("relay: scheduling verified: %s priority %d\n",
               policy == SCHED_FIFO ? "SCHED_FIFO" : "SCHED_OTHER", sp.sched_priority);
    }
    return 0;
}

static int start_log_thread(pthread_t *tid)
{
    pthread_attr_t attr;
    struct sched_param sp = { .sched_priority = 10 };

    pthread_attr_init(&attr);
    pthread_attr_setinheritsched(&attr, PTHREAD_EXPLICIT_SCHED);
    pthread_attr_setschedpolicy(&attr, SCHED_OTHER);
    pthread_attr_setschedparam(&attr, &sp);
    int rc = pthread_create(tid, &attr, log_thread, NULL);
    pthread_attr_destroy(&attr);
    return rc;
}

static void usage(const char *prog)
{
    fprintf(stderr,
        "usage: %s [-p prio] [-c cpu] [-n confirm] [-q] [-o]\n"
        "  -p prio     SCHED_FIFO priority (default %d)\n"
        "  -c cpu      pin relay thread to this CPU (default: float)\n"
        "  -n confirm  consecutive faulty frames before an instantaneous trip (default 1)\n"
        "  -q          quiet: suppress warning-band log lines\n"
        "  -o          baseline: run the relay at SCHED_OTHER instead of SCHED_FIFO\n",
        prog, MG_RELAY_PRIORITY);
}

/* ------------------------------------------------------------------ */
/* main                                                                */
/* ------------------------------------------------------------------ */
int main(int argc, char *argv[])
{
    int prio = MG_RELAY_PRIORITY;
    int cpu  = -1;
    int opt;

    while ((opt = getopt(argc, argv, "p:c:n:qoh")) != -1) {
        switch (opt) {
        case 'p': prio = atoi(optarg); break;
        case 'c': cpu  = atoi(optarg); break;
        case 'n': g_confirm_frames = (uint32_t)atoi(optarg); break;
        case 'q': g_quiet = true; break;
        case 'o': g_use_other = 1; break;
        default:
            usage(argv[0]);
            return (opt == 'h') ? EXIT_SUCCESS : EXIT_FAILURE;
        }
    }
    if (prio < 1 || prio > 254 || cpu > 31 || g_confirm_frames < 1 || g_confirm_frames > 1000) {
        usage(argv[0]);
        return EXIT_FAILURE;
    }

    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = on_signal;
    sigemptyset(&sa.sa_mask);
    sigaction(SIGINT, &sa, NULL);
    sigaction(SIGTERM, &sa, NULL);
    signal(SIGPIPE, SIG_IGN);

    uint64_t cps = SYSPAGE_ENTRY(qtime)->cycles_per_sec;
    if (cps == 0) {
        fprintf(stderr, "relay: invalid cycles_per_sec in syspage\n");
        return EXIT_FAILURE;
    }
    g_cycles_per_us = (double)cps / 1.0e6;

    memset(&g_state, 0, sizeof(g_state));
    g_state.magic          = MG_STATE_MAGIC;
    g_state.version        = MG_PROTO_VERSION;
    g_state.size           = sizeof(grid_state_t);
    g_state.relay_priority = (uint32_t)prio;
    if (g_use_other) {
        g_state.flags |= MG_FLAG_SCHED_OTHER;
    }
    g_state.island_f_hz    = MG_NOMINAL_HZ;
    g_state.island_v_v     = MG_NOMINAL_V;
    actuate_reclose();

    if (setup_realtime(prio, cpu) != 0) {
        return EXIT_FAILURE;
    }

    /*
     * QNX message passing normally lets the receiving thread inherit the
     * sender's priority. For a protection relay we want the opposite: the
     * relay must ALWAYS run at its own priority, whoever feeds it. So we
     * create the channel ourselves with _NTO_CHF_FIXED_PRIORITY and hand it
     * to name_attach() through a dispatch handle.
     */
    bool fixed_prio = true;
    dispatch_t *dpp = NULL;
    int chid = ChannelCreate(_NTO_CHF_FIXED_PRIORITY | _NTO_CHF_DISCONNECT |
                             _NTO_CHF_UNBLOCK | _NTO_CHF_COID_DISCONNECT);
    if (chid != -1) {
        dpp = dispatch_create_channel(chid, DISPATCH_FLAG_NOLOCK);
    }
    if (dpp == NULL) {
        fprintf(stderr, "relay: warning: fixed-priority channel unavailable (%s); "
                        "falling back to priority inheritance\n", strerror(errno));
        if (chid != -1) {
            ChannelDestroy(chid);
        }
        fixed_prio = false;
    }
    if (fixed_prio) {
        g_state.flags |= MG_FLAG_FIXED_PRIO;
    }

    name_attach_t *att = name_attach(dpp, RELAY_CHANNEL_NAME, 0);
    if (att == NULL) {
        fprintf(stderr, "relay: name_attach(%s): %s\n", RELAY_CHANNEL_NAME, strerror(errno));
        return EXIT_FAILURE;
    }

    pthread_t log_tid;
    int rc = start_log_thread(&log_tid);
    if (rc != EOK) {
        fprintf(stderr, "relay: log thread: %s\n", strerror(rc));
        name_detach(att, 0);
        return EXIT_FAILURE;
    }

    printf("relay: channel /dev/name/local/%s (chid %d, %s), ClockCycles %.1f MHz\n"
           "relay: instantaneous: f<%.2f Hz | V<%.1f V | |RoCoF|>%.2f Hz/s (confirm %" PRIu32 ")\n"
           "relay: definite-time: UF1 f<%.2f/%.0fms OF1 f>%.2f/%.0fms OF2 f>%.2f/%.0fms "
           "OV1 V>%.0f/%.0fms OV2 V>%.0f/%.0fms\n"
           "relay: sync-check: dtheta<%.0f deg, df<%.2f Hz, dV<%.0f V\n"
           "relay: waiting for telemetry...\n",
           RELAY_CHANNEL_NAME, att->chid,
           fixed_prio ? "fixed priority, no inheritance" : "priority inheritance",
           (double)cps / 1e6,
           MG_TRIP_UNDERFREQ_HZ, MG_TRIP_UNDERVOLT_V, MG_TRIP_ROCOF_HZ_S, g_confirm_frames,
           MG_UF1_HZ, MG_UF1_MS, MG_OF1_HZ, MG_OF1_MS, MG_OF2_HZ, MG_OF2_MS,
           MG_OV1_V, MG_OV1_MS, MG_OV2_V, MG_OV2_MS,
           MG_SYNC_MAX_DTHETA_DEG, MG_SYNC_MAX_DF_HZ, MG_SYNC_MAX_DV_V);
    fflush(stdout);

    publish_state();

    relay_msg_t msg;
    const uint64_t wdog_ns = (uint64_t)MG_RELAY_WATCHDOG_MS * 1000000ull;

    while (!g_stop) {
        uint64_t timeout = wdog_ns;
        TimerTimeout(CLOCK_MONOTONIC, _NTO_TIMEOUT_RECEIVE, NULL, &timeout, NULL);

        int rcvid = MsgReceive(att->chid, &msg, sizeof(msg), NULL);
        uint64_t t_rx = ClockCycles();

        if (rcvid == -1) {
            if (errno == ETIMEDOUT) {
                handle_watchdog();
            } else if (errno != EINTR) {
                fprintf(stderr, "relay: MsgReceive: %s\n", strerror(errno));
                break;
            }
            continue;
        }

        if (rcvid == 0) {                       /* pulse */
            switch (msg.pulse.code) {
            case _PULSE_CODE_DISCONNECT:
                ConnectDetach(msg.pulse.scoid); /* client went away */
                break;
            case _PULSE_CODE_UNBLOCK:
                /* we always reply immediately; nothing is held */
                break;
            default:
                break;
            }
            continue;
        }

        if (msg.type == _IO_CONNECT) {          /* name_open() handshake */
            MsgReply(rcvid, EOK, NULL, 0);
            continue;
        }
        if (msg.type > _IO_BASE && msg.type <= _IO_MAX) {
            MsgError(rcvid, ENOSYS);            /* other I/O messages */
            continue;
        }
        if (msg.tel.version != MG_PROTO_VERSION) {
            reply_state(rcvid, MG_ERR_BAD_MSG, MG_EVT_NONE);
            continue;
        }

        switch (msg.type) {
        case MG_MSG_TELEMETRY:      handle_telemetry(rcvid, &msg.tel, t_rx); break;
        case MG_MSG_RESET:          handle_reset(rcvid);                     break;
        case MG_MSG_UNSAFE_RECLOSE: handle_unsafe_reclose(rcvid);            break;
        case MG_MSG_MANUAL_OPEN:    handle_manual_open(rcvid);               break;
        case MG_MSG_QUERY:          reply_state(rcvid, MG_OK, MG_EVT_NONE);  break;
        default:                    MsgError(rcvid, ENOSYS);                 break;
        }
    }

    printf("\nrelay: stopping (frames=%" PRIu64 ", trips=%" PRIu32 ")\n",
           g_state.frames_rx, g_state.trip_count);
    g_stop = 1;
    pthread_join(log_tid, NULL);
    if (g_dev_fd >= 0) {
        close(g_dev_fd);
    }
    name_detach(att, 0);
    if (dpp != NULL) {
        dispatch_destroy(dpp);
    }
    return EXIT_SUCCESS;
}
