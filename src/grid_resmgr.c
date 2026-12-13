/*
 * grid_resmgr.c - POSIX /dev/microgrid resource manager
 *
 * Copyright (c) 2026 Gridsentinel contributors
 * SPDX-License-Identifier: MIT
 *
 * Mounts /dev/microgrid in the QNX path space so that any POSIX client can
 * observe the microgrid:
 *
 *   open()  -> an extended OCB is allocated and a consistent JSON snapshot
 *              of the grid is frozen into it (one snapshot per open, so a
 *              reader never sees a torn record even if it reads 1 byte at
 *              a time while the relay keeps publishing).
 *   read()  -> returns the snapshot (`cat /dev/microgrid`).
 *   write() -> accepts exactly one binary grid_state_t from the protection
 *              relay (magic/version/size checked), updates the live state
 *              and appends to a 100-sample history ring (2 s @ 50 Hz).
 *
 * Usage:
 *   grid_resmgr [-v]            run the resource manager (foreground)
 *   grid_resmgr -w <ms>         watch mode: print one JSON line every <ms>
 *                               (used by the Windows SCADA dashboard over SSH)
 */
#include <errno.h>
#include <pthread.h>
#include <fcntl.h>
#include <inttypes.h>
#include <signal.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <devctl.h>
#include <sys/procfs.h>
#include <sys/syspage.h>

/* Extended OCB: must be declared before <sys/iofunc.h> */
struct mg_ocb;
#define IOFUNC_OCB_T struct mg_ocb
#include <sys/iofunc.h>
#include <sys/dispatch.h>

#include "microgrid.h"

#define MG_JSON_MAX     16384
#define MG_HIST_LEN     100

typedef struct mg_ocb {
    iofunc_ocb_t hdr;               /* MUST be first */
    size_t       snap_len;
    char         snap[MG_JSON_MAX];
} mg_ocb_t;

typedef struct {
    double t_ms;
    double f;
    double v;
    double rocof;
    int    pcc_open;
    double bus_f;       /* 400 V bus side of the PCC */
    double bus_v;
    double bus_rocof;
} hist_sample_t;

/* ------------------------------------------------------------------ */
/* Resource-manager state (single-threaded dispatch loop: no locking)  */
/* ------------------------------------------------------------------ */
static grid_state_t       g_state;
static bool               g_have_state;
static uint64_t           g_last_write_ns;
static uint64_t           g_writes;
static uint64_t           g_rejected;
static hist_sample_t      g_hist[MG_HIST_LEN];
static unsigned           g_hist_head;      /* next slot to write */
static unsigned           g_hist_count;
static bool               g_verbose;
static volatile sig_atomic_t g_stop;

static resmgr_connect_funcs_t g_connect_funcs;
static resmgr_io_funcs_t      g_io_funcs;
static iofunc_attr_t          g_attr;

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */
static uint64_t mono_ns(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000000ull + (uint64_t)ts.tv_nsec;
}

static void on_signal(int signo)
{
    (void)signo;
    g_stop = 1;
}

/* Bounded appender: never overflows, remembers truncation. */
typedef struct {
    char   *buf;
    size_t  cap;
    size_t  len;
    bool    truncated;
} sbuf_t;

static void sb_printf(sbuf_t *sb, const char *fmt, ...)
    __attribute__((format(printf, 2, 3)));

static void sb_printf(sbuf_t *sb, const char *fmt, ...)
{
    if (sb->truncated) {
        return;
    }
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(sb->buf + sb->len, sb->cap - sb->len, fmt, ap);
    va_end(ap);
    if (n < 0 || (size_t)n >= sb->cap - sb->len) {
        sb->truncated = true;
        sb->buf[sb->len] = '\0';
        return;
    }
    sb->len += (size_t)n;
}

static void cause_json(sbuf_t *sb, uint32_t cause)
{
    bool first = true;
    sb_printf(sb, "[");
    for (unsigned st = 0; st < MG_NUM_STAGES; st++) {
        if (cause & MG_CAUSE_BIT(st)) {
            sb_printf(sb, "%s\"%s\"", first ? "" : ",", mg_stage_str(st));
            first = false;
        }
    }
    sb_printf(sb, "]");
}

static void lock_json(sbuf_t *sb, uint32_t r)
{
    static const struct { uint32_t bit; const char *name; } map[] = {
        { MG_LOCK_GRID_UNSTABLE, "GRID_UNSTABLE" }, { MG_LOCK_DTHETA, "DTHETA" },
        { MG_LOCK_DF, "DF" }, { MG_LOCK_DV, "DV" }
    };
    bool first = true;
    sb_printf(sb, "[");
    for (size_t i = 0; i < sizeof(map) / sizeof(map[0]); i++) {
        if (r & map[i].bit) {
            sb_printf(sb, "%s\"%s\"", first ? "" : ",", map[i].name);
            first = false;
        }
    }
    sb_printf(sb, "]");
}

/* ------------------------------------------------------------------ */
/* Per-CPU load from procnto's idle threads (pid 1, tid = cpu + 1)     */
/* ------------------------------------------------------------------ */
#define MG_MAX_CPUS 32
static int      g_ncpu;
static bool     g_cpu_ok = true;
static bool     g_cpu_valid;
static uint64_t g_cpu_prev_ns;
static uint64_t g_idle_prev[MG_MAX_CPUS];
static double   g_cpu_load[MG_MAX_CPUS];

static void cpu_update(void)
{
    if (!g_cpu_ok) {
        return;
    }
    uint64_t now = mono_ns();
    if (g_cpu_prev_ns != 0 && now - g_cpu_prev_ns < 200000000ull) {
        return;                                 /* keep >= 200 ms windows */
    }
    if (g_ncpu <= 0) {
        g_ncpu = _syspage_ptr->num_cpu;
        if (g_ncpu > MG_MAX_CPUS) g_ncpu = MG_MAX_CPUS;
    }
    int fd = open("/proc/1/ctl", O_RDONLY);
    if (fd < 0) {
        fd = open("/proc/1/as", O_RDONLY);
    }
    if (fd < 0) {
        g_cpu_ok = false;
        return;
    }
    for (int i = 0; i < g_ncpu; i++) {
        procfs_status st;
        memset(&st, 0, sizeof(st));
        st.tid = (pthread_t)(i + 1);
        if (devctl(fd, DCMD_PROC_TIDSTATUS, &st, sizeof(st), NULL) != EOK ||
            st.tid != (pthread_t)(i + 1)) {
            g_cpu_ok = false;
            break;
        }
        if (g_cpu_prev_ns != 0) {
            double idle = (double)(st.sutime - g_idle_prev[i]) / (double)(now - g_cpu_prev_ns);
            double busy = 1.0 - idle;
            g_cpu_load[i] = (busy < 0.0) ? 0.0 : (busy > 1.0) ? 1.0 : busy;
        }
        g_idle_prev[i] = st.sutime;
    }
    close(fd);
    if (g_cpu_ok) {
        g_cpu_valid = (g_cpu_prev_ns != 0);
        g_cpu_prev_ns = now;
    }
}

/* Render the current state as a single JSON line terminated by '\n'. */
static size_t build_json(char *out, size_t cap)
{
    sbuf_t sb = { .buf = out, .cap = cap, .len = 0, .truncated = false };
    const grid_state_t *s = &g_state;
    uint64_t now = mono_ns();
    double age_ms = g_have_state ? (double)(now - g_last_write_ns) / 1e6 : -1.0;

    cpu_update();

    sb_printf(&sb,
        "{\"v\":%d,\"relay_online\":%s,\"age_ms\":%.1f,"
        "\"seq\":%" PRIu32 ",\"scenario\":\"%s\","
        "\"frequency_hz\":%.4f,\"voltage_v\":%.2f,\"rocof_hz_s\":%.3f,\"pv_pct\":%.1f,"
        "\"pcc_breaker\":\"%s\",\"critical_load\":\"%s\",\"ev_load\":\"%s\","
        "\"protection\":\"%s\",\"sync_state\":\"%s\",",
        MG_PROTO_VERSION, g_have_state ? "true" : "false", age_ms,
        s->seq, mg_scn_str(s->scenario),
        s->frequency_hz, s->voltage_v, s->rocof_hz_s, s->pv_pct,
        mg_pcc_str(s->pcc_breaker), mg_load_str(s->critical_load),
        mg_load_str(s->ev_load), mg_prot_str(s->protection), mg_sync_str(s->sync_state));

    sb_printf(&sb,
        "\"island_f_hz\":%.4f,\"island_v_v\":%.2f,\"island_rocof_hz_s\":%.3f,"
        "\"bus_f_hz\":%.4f,\"bus_v_v\":%.2f,\"bus_rocof_hz_s\":%.3f,\"dtheta_deg\":%.2f,"
        "\"sync_df_hz\":%.4f,\"sync_dv_v\":%.2f,"
        "\"reclose_count\":%" PRIu32 ",\"lockout_count\":%" PRIu32 ",\"last_lockout_reason\":",
        s->island_f_hz, s->island_v_v, (double)s->island_rocof_hz_s,
        s->island_f_hz, s->island_v_v, (double)s->island_rocof_hz_s, s->dtheta_deg,
        s->frequency_hz - s->island_f_hz, s->voltage_v - s->island_v_v,
        s->reclose_count, s->lockout_count);
    lock_json(&sb, s->last_lockout_reason);

    sb_printf(&sb,
        ",\"trip_count\":%" PRIu32 ",\"last_trip_us\":%.2f,"
        "\"last_decision_us\":%.2f,\"last_clearing_ms\":%.1f,\"last_trip_t_ms\":%.1f,"
        "\"last_trip_cause\":",
        s->trip_count, s->last_trip_us, s->last_decision_us,
        s->last_clearing_ms, (double)s->last_trip_t_ns / 1e6);
    cause_json(&sb, s->last_trip_cause);

    sb_printf(&sb, ",\"pickup\":{");
    for (unsigned st = 0; st < MG_NUM_STAGES; st++) {
        sb_printf(&sb, "%s\"%s\":%.3f", st ? "," : "", mg_stage_str(st),
                  (double)s->pickup_progress[st]);
    }
    sb_printf(&sb, "},\"pickup_active\":");
    cause_json(&sb, s->pickup_mask);

    sb_printf(&sb,
        ",\"ipc_lat_last_us\":%.2f,\"ipc_lat_avg_us\":%.2f,"
        "\"ipc_lat_max_us\":%.2f,\"frames_rx\":%" PRIu64 ","
        "\"cpu_hogs\":%" PRIu32 ",\"relay_priority\":%" PRIu32 ",\"relay_policy\":\"%s\","
        "\"fixed_priority_channel\":%s,\"comms_loss\":%s,\"sync_ok\":%s,\"t_ms\":%.1f,"
        "\"resmgr_writes\":%" PRIu64 ",\"resmgr_rejected\":%" PRIu64 ",",
        s->ipc_lat_last_us, s->ipc_lat_avg_us, s->ipc_lat_max_us,
        s->frames_rx, s->cpu_hogs, s->relay_priority,
        (s->flags & MG_FLAG_SCHED_OTHER) ? "SCHED_OTHER" : "SCHED_FIFO",
        (s->flags & MG_FLAG_FIXED_PRIO) ? "true" : "false",
        (s->flags & MG_FLAG_COMMS_LOSS) ? "true" : "false",
        (s->flags & MG_FLAG_SYNC_OK) ? "true" : "false",
        (double)s->t_mono_ns / 1e6, g_writes, g_rejected);

    sb_printf(&sb, "\"lat_hist_edges_us\":[");
    for (unsigned i = 0; i < MG_LAT_EDGES; i++) {
        sb_printf(&sb, "%s%g", i ? "," : "", mg_lat_edges_us[i]);
    }
    sb_printf(&sb, "],\"lat_hist\":[");
    for (unsigned i = 0; i < MG_LAT_BUCKETS; i++) {
        sb_printf(&sb, "%s%" PRIu32, i ? "," : "", s->lat_hist[i]);
    }
    sb_printf(&sb, "],\"cpu\":");
    if (g_cpu_valid) {
        sb_printf(&sb, "[");
        for (int i = 0; i < g_ncpu; i++) {
            sb_printf(&sb, "%s%.3f", i ? "," : "", g_cpu_load[i]);
        }
        sb_printf(&sb, "]");
    } else {
        sb_printf(&sb, "null");
    }

    sb_printf(&sb,
        ",\"settings\":{\"uf_fast_hz\":%.2f,\"uv_fast_v\":%.1f,\"rocof_hz_s\":%.2f,"
        "\"uf1_hz\":%.2f,\"uf1_ms\":%.0f,\"of1_hz\":%.2f,\"of1_ms\":%.0f,"
        "\"of2_hz\":%.2f,\"of2_ms\":%.0f,\"ov1_v\":%.1f,\"ov1_ms\":%.0f,"
        "\"ov2_v\":%.1f,\"ov2_ms\":%.0f,\"warn_uf_hz\":%.2f,\"warn_of_hz\":%.2f,"
        "\"warn_uv_v\":%.1f,\"warn_ov_v\":%.1f,\"warn_rocof\":%.2f,"
        "\"sync_dtheta_deg\":%.1f,\"sync_df_hz\":%.2f,\"sync_dv_v\":%.1f,"
        "\"latency_budget_us\":%.1f},\"hist\":[",
        MG_TRIP_UNDERFREQ_HZ, MG_TRIP_UNDERVOLT_V, MG_TRIP_ROCOF_HZ_S,
        MG_UF1_HZ, MG_UF1_MS, MG_OF1_HZ, MG_OF1_MS, MG_OF2_HZ, MG_OF2_MS,
        MG_OV1_V, MG_OV1_MS, MG_OV2_V, MG_OV2_MS,
        MG_WARN_UNDERFREQ_HZ, MG_WARN_OVERFREQ_HZ, MG_WARN_UNDERVOLT_V, MG_WARN_OVERVOLT_V,
        MG_WARN_ROCOF_HZ_S, MG_SYNC_MAX_DTHETA_DEG, MG_SYNC_MAX_DF_HZ, MG_SYNC_MAX_DV_V,
        MG_LATENCY_BUDGET_US);

    /* History, oldest first: [t_ms, f, V, RoCoF, pcc_open, f_bus, V_bus, RoCoF_bus] */
    unsigned start = (g_hist_head + MG_HIST_LEN - g_hist_count) % MG_HIST_LEN;
    for (unsigned i = 0; i < g_hist_count; i++) {
        const hist_sample_t *h = &g_hist[(start + i) % MG_HIST_LEN];
        sb_printf(&sb, "%s[%.1f,%.4f,%.2f,%.3f,%d,%.4f,%.2f,%.3f]", i ? "," : "",
                  h->t_ms, h->f, h->v, h->rocof, h->pcc_open,
                  h->bus_f, h->bus_v, h->bus_rocof);
    }
    sb_printf(&sb, "]}\n");

    if (sb.truncated) {
        /* Never emit invalid JSON: fall back to a minimal record. */
        int n = snprintf(out, cap, "{\"v\":%d,\"error\":\"snapshot truncated\"}\n",
                         MG_PROTO_VERSION);
        return (n > 0 && (size_t)n < cap) ? (size_t)n : 0;
    }
    return sb.len;
}

/* ------------------------------------------------------------------ */
/* Extended-OCB allocation: freeze a snapshot per open()               */
/* ------------------------------------------------------------------ */
static IOFUNC_OCB_T *mg_ocb_calloc(resmgr_context_t *ctp, IOFUNC_ATTR_T *attr)
{
    (void)ctp;
    (void)attr;
    mg_ocb_t *ocb = calloc(1, sizeof(*ocb));
    if (ocb == NULL) {
        return NULL;
    }
    ocb->snap_len = build_json(ocb->snap, sizeof(ocb->snap));
    return ocb;
}

static void mg_ocb_free(IOFUNC_OCB_T *ocb)
{
    free(ocb);
}

static iofunc_funcs_t g_ocb_funcs = {
    .nfuncs     = _IOFUNC_NFUNCS,
    .ocb_calloc = mg_ocb_calloc,
    .ocb_free   = mg_ocb_free
};

static iofunc_mount_t g_mount = { .funcs = &g_ocb_funcs };

/* ------------------------------------------------------------------ */
/* I/O handlers                                                        */
/* ------------------------------------------------------------------ */
static int io_read(resmgr_context_t *ctp, io_read_t *msg, RESMGR_OCB_T *ocb)
{
    int status = iofunc_read_verify(ctp, msg, &ocb->hdr, NULL);
    if (status != EOK) {
        return status;
    }
    if ((msg->i.xtype & _IO_XTYPE_MASK) != _IO_XTYPE_NONE) {
        return ENOSYS;
    }

    size_t want = (size_t)_IO_READ_GET_NBYTES(msg);
    size_t off  = (ocb->hdr.offset < 0) ? 0 : (size_t)ocb->hdr.offset;
    size_t left = (off < ocb->snap_len) ? ocb->snap_len - off : 0;
    size_t n    = (want < left) ? want : left;
    int nparts  = 0;

    if (n > 0) {
        SETIOV(ctp->iov, ocb->snap + off, n);
        ocb->hdr.offset += (off_t)n;
        nparts = 1;
    }
    _IO_SET_READ_NBYTES(ctp, n);

    if (n > 0) {
        ocb->hdr.attr->flags |= IOFUNC_ATTR_ATIME;
    }
    return _RESMGR_NPARTS(nparts);
}

static void hist_push(const grid_state_t *s)
{
    hist_sample_t *h = &g_hist[g_hist_head];
    h->t_ms  = (double)s->t_mono_ns / 1e6;
    h->f     = s->frequency_hz;
    h->v     = s->voltage_v;
    h->rocof = s->rocof_hz_s;
    h->pcc_open = (s->pcc_breaker == PCC_OPEN_ISLANDED);
    /* island_* tracks the utility while the PCC is closed, so it is the bus */
    h->bus_f     = s->island_f_hz;
    h->bus_v     = s->island_v_v;
    h->bus_rocof = s->island_rocof_hz_s;
    g_hist_head = (g_hist_head + 1) % MG_HIST_LEN;
    if (g_hist_count < MG_HIST_LEN) {
        g_hist_count++;
    }
}

static int io_write(resmgr_context_t *ctp, io_write_t *msg, RESMGR_OCB_T *ocb)
{
    int status = iofunc_write_verify(ctp, msg, &ocb->hdr, NULL);
    if (status != EOK) {
        return status;
    }
    if ((msg->i.xtype & _IO_XTYPE_MASK) != _IO_XTYPE_NONE) {
        return ENOSYS;
    }

    size_t nbytes = (size_t)_IO_WRITE_GET_NBYTES(msg);
    if (nbytes != sizeof(grid_state_t)) {
        g_rejected++;
        return EINVAL;          /* only whole binary records accepted */
    }

    grid_state_t incoming;
    ssize_t got = resmgr_msgget(ctp, &incoming, sizeof(incoming), sizeof(msg->i));
    if (got != (ssize_t)sizeof(incoming)) {
        g_rejected++;
        return EIO;
    }
    if (incoming.magic != MG_STATE_MAGIC ||
        incoming.version != MG_PROTO_VERSION ||
        incoming.size != sizeof(grid_state_t)) {
        g_rejected++;
        return EBADMSG;
    }

    bool changed = !g_have_state ||
                   incoming.pcc_breaker != g_state.pcc_breaker ||
                   incoming.protection  != g_state.protection;

    g_state = incoming;
    g_have_state = true;
    g_last_write_ns = mono_ns();
    g_writes++;
    hist_push(&incoming);

    if (g_verbose && changed) {
        printf("grid_resmgr: protection=%s pcc=%s ev=%s hospital=%s trips=%" PRIu32 "\n",
               mg_prot_str(incoming.protection), mg_pcc_str(incoming.pcc_breaker),
               mg_load_str(incoming.ev_load), mg_load_str(incoming.critical_load),
               incoming.trip_count);
        fflush(stdout);
    }

    _IO_SET_WRITE_NBYTES(ctp, nbytes);
    ocb->hdr.attr->flags |= IOFUNC_ATTR_MTIME | IOFUNC_ATTR_CTIME;
    return _RESMGR_NPARTS(0);
}

/* ------------------------------------------------------------------ */
/* Watch mode (client): print one JSON line every <ms> milliseconds    */
/* ------------------------------------------------------------------ */
static int watch_mode(long interval_ms)
{
    static char buf[MG_JSON_MAX];
    struct timespec period = {
        .tv_sec  = interval_ms / 1000,
        .tv_nsec = (interval_ms % 1000) * 1000000L
    };

    setvbuf(stdout, NULL, _IOFBF, MG_JSON_MAX);
    while (!g_stop) {
        int fd = open(DEV_NODE_PATH, O_RDONLY);
        if (fd < 0) {
            /* machine-readable error line so the dashboard can show it */
            printf("{\"v\":%d,\"relay_online\":false,\"error\":\"open %s: %s\"}\n",
                   MG_PROTO_VERSION, DEV_NODE_PATH, strerror(errno));
            if (fflush(stdout) != 0) {
                return EXIT_SUCCESS;
            }
        } else {
            size_t total = 0;
            for (;;) {
                ssize_t n = read(fd, buf + total, sizeof(buf) - 1 - total);
                if (n > 0) {
                    total += (size_t)n;
                    if (total >= sizeof(buf) - 1) {
                        break;
                    }
                } else if (n == 0) {
                    break;
                } else if (errno != EINTR) {
                    break;
                }
            }
            close(fd);
            if (total > 0) {
                fwrite(buf, 1, total, stdout);
                if (fflush(stdout) != 0) {
                    return EXIT_SUCCESS;    /* SSH pipe closed */
                }
            }
        }
        nanosleep(&period, NULL);
    }
    return EXIT_SUCCESS;
}

static void usage(const char *prog)
{
    fprintf(stderr,
        "usage: %s [-v]          run /dev/microgrid resource manager\n"
        "       %s -w <ms>       watch mode: print a JSON snapshot every <ms>\n",
        prog, prog);
}

/* ------------------------------------------------------------------ */
/* main                                                                */
/* ------------------------------------------------------------------ */
int main(int argc, char *argv[])
{
    long watch_ms = 0;
    int opt;

    while ((opt = getopt(argc, argv, "vw:h")) != -1) {
        switch (opt) {
        case 'v':
            g_verbose = true;
            break;
        case 'w':
            watch_ms = strtol(optarg, NULL, 10);
            if (watch_ms < 20 || watch_ms > 60000) {
                fprintf(stderr, "watch interval must be 20..60000 ms\n");
                return EXIT_FAILURE;
            }
            break;
        default:
            usage(argv[0]);
            return (opt == 'h') ? EXIT_SUCCESS : EXIT_FAILURE;
        }
    }

    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = on_signal;
    sigemptyset(&sa.sa_mask);
    sigaction(SIGINT, &sa, NULL);
    sigaction(SIGTERM, &sa, NULL);
    signal(SIGPIPE, SIG_IGN);

    if (watch_ms > 0) {
        return watch_mode(watch_ms);
    }

    /* Initial state: grid-connected, nothing published yet */
    memset(&g_state, 0, sizeof(g_state));
    g_state.magic          = MG_STATE_MAGIC;
    g_state.version        = MG_PROTO_VERSION;
    g_state.size           = sizeof(grid_state_t);
    g_state.pcc_breaker    = PCC_CLOSED;
    g_state.critical_load  = LOAD_ENERGIZED;
    g_state.ev_load        = LOAD_ENERGIZED;
    g_state.protection     = PROT_NORMAL;

    dispatch_t *dpp = dispatch_create();
    if (dpp == NULL) {
        fprintf(stderr, "grid_resmgr: dispatch_create: %s\n", strerror(errno));
        return EXIT_FAILURE;
    }

    resmgr_attr_t rattr;
    memset(&rattr, 0, sizeof(rattr));
    rattr.nparts_max   = 1;
    rattr.msg_max_size = 2048;

    iofunc_func_init(_RESMGR_CONNECT_NFUNCS, &g_connect_funcs,
                     _RESMGR_IO_NFUNCS, &g_io_funcs);
    g_io_funcs.read  = io_read;
    g_io_funcs.write = io_write;

    /* 0644: anyone may read telemetry, only root (the relay) may write */
    iofunc_attr_init(&g_attr, S_IFNAM | 0644, NULL, NULL);
    g_attr.mount  = &g_mount;
    g_attr.nbytes = 0;

    int id = resmgr_attach(dpp, &rattr, DEV_NODE_PATH, _FTYPE_ANY, 0,
                           &g_connect_funcs, &g_io_funcs, &g_attr);
    if (id == -1) {
        fprintf(stderr, "grid_resmgr: resmgr_attach(%s): %s (are you root?)\n",
                DEV_NODE_PATH, strerror(errno));
        return EXIT_FAILURE;
    }

    dispatch_context_t *ctp = dispatch_context_alloc(dpp);
    if (ctp == NULL) {
        fprintf(stderr, "grid_resmgr: dispatch_context_alloc: %s\n", strerror(errno));
        resmgr_detach(dpp, id, 0);
        return EXIT_FAILURE;
    }

    printf("grid_resmgr: %s online (pid %d). Try: cat %s\n",
           DEV_NODE_PATH, (int)getpid(), DEV_NODE_PATH);
    fflush(stdout);

    while (!g_stop) {
        dispatch_context_t *next = dispatch_block(ctp);
        if (next == NULL) {
            if (errno == EINTR) {
                continue;               /* signal: loop re-checks g_stop */
            }
            fprintf(stderr, "grid_resmgr: dispatch_block: %s\n", strerror(errno));
            break;
        }
        ctp = next;
        dispatch_handler(ctp);
    }

    printf("grid_resmgr: shutting down, detaching %s\n", DEV_NODE_PATH);
    resmgr_detach(dpp, id, _RESMGR_DETACH_ALL);
    dispatch_context_free(ctp);
    dispatch_destroy(dpp);
    return EXIT_SUCCESS;
}
