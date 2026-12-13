/*
 * microgrid.h - Shared IPC contract for Gridsentinel (protocol v2)
 *
 * Copyright (c) 2026 Gridsentinel contributors
 * SPDX-License-Identifier: MIT
 *
 * Three processes share this header:
 *
 *   fault_sim  --MsgSend(grid_telemetry_msg_t)-->  protection_relay
 *              <--MsgReply(grid_relay_reply_t)---
 *
 *   protection_relay --write(grid_state_t)--> /dev/microgrid (grid_resmgr)
 *   cat /dev/microgrid  <-- JSON telemetry snapshot
 *
 * Every struct is fixed-size, naturally aligned and versioned so the
 * binaries can be rebuilt independently without silent ABI drift.
 *
 * The protection settings below are an IEEE 1547-2018-inspired adaptation
 * to a 50 Hz / 230 V system with shortened clearing times for demonstration.
 * They are NOT certified settings.
 */
#ifndef MICROGRID_H
#define MICROGRID_H

#include <stdint.h>
#include <sys/iomsg.h>      /* _IO_MAX: custom message types start above it */

/* ------------------------------------------------------------------ */
/* Names                                                               */
/* ------------------------------------------------------------------ */
#define RELAY_CHANNEL_NAME      "microgrid_relay"   /* /dev/name/local/... */
#define DEV_NODE_PATH           "/dev/microgrid"

/* ------------------------------------------------------------------ */
/* Scheduling                                                          */
/* ------------------------------------------------------------------ */
#define MG_RELAY_PRIORITY       30      /* SCHED_FIFO, hard real-time   */
#define MG_SIM_PRIORITY         10      /* SCHED_FIFO, telemetry source */
#define MG_HOG_PRIORITY         9       /* SCHED_OTHER, background load */
#define MG_HOG_THREADS          4

/* ------------------------------------------------------------------ */
/* Nominal system                                                      */
/* ------------------------------------------------------------------ */
#define MG_NOMINAL_HZ           50.00
#define MG_NOMINAL_V            230.0

/* ------------------------------------------------------------------ */
/* Protection stages                                                   */
/*   instantaneous: trip on the first violating frame                  */
/*   definite-time: trip when the pickup persists for the clearing time*/
/* ------------------------------------------------------------------ */
enum {
    MG_STG_UF_FAST = 0,     /* f   < 49.20 Hz          instantaneous  */
    MG_STG_UV_FAST,         /* V   < 205.0 V           instantaneous  */
    MG_STG_ROCOF,           /* |df/dt| > 1.50 Hz/s     instantaneous  */
    MG_STG_UF1,             /* f   < 49.50 Hz          2.00 s         */
    MG_STG_OF1,             /* f   > 50.50 Hz          2.00 s         */
    MG_STG_OF2,             /* f   > 51.20 Hz          0.16 s         */
    MG_STG_OV1,             /* V   > 253.0 V (1.10 pu) 2.00 s         */
    MG_STG_OV2,             /* V   > 276.0 V (1.20 pu) 0.16 s         */
    MG_NUM_STAGES
};

#define MG_TRIP_UNDERFREQ_HZ    49.20
#define MG_TRIP_UNDERVOLT_V     205.0
#define MG_TRIP_ROCOF_HZ_S      1.50
#define MG_UF1_HZ               49.50
#define MG_UF1_MS               2000.0
#define MG_OF1_HZ               50.50
#define MG_OF1_MS               2000.0
#define MG_OF2_HZ               51.20
#define MG_OF2_MS               160.0
#define MG_OV1_V                253.0
#define MG_OV1_MS               2000.0
#define MG_OV2_V                276.0
#define MG_OV2_MS               160.0

/* Trip-cause bitmask: one bit per stage */
#define MG_CAUSE_NONE           0x0u
#define MG_CAUSE_BIT(stage)     (1u << (stage))
#define MG_CAUSE_UNDERFREQ      MG_CAUSE_BIT(MG_STG_UF_FAST)
#define MG_CAUSE_UNDERVOLT      MG_CAUSE_BIT(MG_STG_UV_FAST)
#define MG_CAUSE_ROCOF          MG_CAUSE_BIT(MG_STG_ROCOF)

/* Alarm (warning) band -> no breaker action, operator alert only */
#define MG_WARN_UNDERFREQ_HZ    49.80
#define MG_WARN_OVERFREQ_HZ     50.20
#define MG_WARN_UNDERVOLT_V     218.0
#define MG_WARN_OVERVOLT_V      245.0
#define MG_WARN_ROCOF_HZ_S      0.50

/* ------------------------------------------------------------------ */
/* Sync-check (ANSI 25) and grid-forming island model                  */
/* ------------------------------------------------------------------ */
#define MG_RESYNC_FRAMES        100      /* utility stable for 100 ms @ 1 kHz */
#define MG_SYNC_MAX_DTHETA_DEG  5.0
#define MG_SYNC_MAX_DF_HZ       0.05
#define MG_SYNC_MAX_DV_V        3.0
#define MG_SYNC_KP              2.0      /* synchronizer phase gain, 1/s     */
#define MG_SYNC_CLOSE_DEG       2.0      /* synchronizer issues close inside */
#define MG_ISLAND_F_MIN         49.50
#define MG_ISLAND_F_MAX         50.50
#define MG_ISLAND_V_MIN         207.0
#define MG_ISLAND_V_MAX         253.0
/* Grid-forming recovery: 2nd-order V/f response from the post-trip bus
 * state back to nominal; wn 110 rad/s, zeta 0.75 settles in ~50 ms. */
#define MG_ISLAND_WN            110.0
#define MG_ISLAND_ZETA          0.75

/* Lockout reasons (bitmask) */
#define MG_LOCK_GRID_UNSTABLE   0x1u
#define MG_LOCK_DTHETA          0x2u
#define MG_LOCK_DF              0x4u
#define MG_LOCK_DV              0x8u

#define MG_TELEMETRY_RATE_HZ    1000
#define MG_PUBLISH_EVERY_N      20       /* relay -> /dev/microgrid at 50 Hz */
#define MG_RELAY_WATCHDOG_MS    100      /* telemetry-loss detection       */
#define MG_LATENCY_BUDGET_US    20.0     /* target shown by the HMI        */

/* ------------------------------------------------------------------ */
/* Latency histogram (sample -> reply-ready, every frame)              */
/* bucket 0: < edge[0]; bucket i: [edge[i-1], edge[i]); last: >= max   */
/* ------------------------------------------------------------------ */
#define MG_LAT_EDGES            20
#define MG_LAT_BUCKETS          (MG_LAT_EDGES + 1)
static const double mg_lat_edges_us[MG_LAT_EDGES] = {
    1, 2, 3, 4, 5, 6, 8, 10, 12, 15, 20, 30, 50, 100, 200, 500,
    1000, 2000, 5000, 10000
};

/* ------------------------------------------------------------------ */
/* Message types (must be > _IO_MAX so they never collide with I/O)    */
/* ------------------------------------------------------------------ */
#define MG_MSG_BASE             (_IO_MAX + 0x0100)
#define MG_MSG_TELEMETRY        (MG_MSG_BASE + 1)
#define MG_MSG_RESET            (MG_MSG_BASE + 2)   /* sync-check & re-close  */
#define MG_MSG_QUERY            (MG_MSG_BASE + 3)
#define MG_MSG_UNSAFE_RECLOSE   (MG_MSG_BASE + 4)   /* close without sync     */
#define MG_MSG_MANUAL_OPEN      (MG_MSG_BASE + 5)   /* operator islanding     */

#define MG_PROTO_VERSION        2

/* ------------------------------------------------------------------ */
/* Enumerations (stored as uint32_t on the wire)                       */
/* ------------------------------------------------------------------ */
typedef enum {
    PCC_CLOSED          = 0,     /* grid-connected                      */
    PCC_OPEN_ISLANDED   = 1      /* utility breaker open, islanded      */
} pcc_state_t;

typedef enum {
    LOAD_ENERGIZED      = 0,
    LOAD_SHED           = 1
} load_state_t;

typedef enum {
    PROT_NORMAL         = 0,
    PROT_WARNING        = 1,
    PROT_TRIPPED        = 2,
    PROT_ISLANDED       = 3      /* operator opened the PCC (no fault)  */
} prot_state_t;

typedef enum {
    SYNC_IDLE           = 0,     /* grid-tied                           */
    SYNC_WAITING        = 1,     /* islanded, synchronizer not engaged  */
    SYNC_SYNCING        = 2      /* synchronizer steering the island    */
} sync_state_t;

typedef enum {
    SCN_NORMAL          = 1,
    SCN_SOLAR_SAG       = 2,
    SCN_BLACKOUT        = 3,
    SCN_OVERFREQ        = 4,
    SCN_SWELL           = 5,
    SCN_CUSTOM          = 6
} scenario_t;

/* grid_state_t.flags */
#define MG_FLAG_SCHED_OTHER     0x8u     /* relay runs SCHED_OTHER (-o) */
#define MG_FLAG_COMMS_LOSS      0x1u     /* relay watchdog expired          */
#define MG_FLAG_SYNC_OK         0x2u     /* utility stable window satisfied */
#define MG_FLAG_FIXED_PRIO      0x4u     /* relay channel has no inheritance*/

/* Reply status codes */
#define MG_OK                   0
#define MG_ERR_SYNC_CHECK       1        /* re-close refused (lockout)      */
#define MG_ERR_BAD_MSG          2

/* Reply events */
#define MG_EVT_NONE             0
#define MG_EVT_WARNING          1
#define MG_EVT_TRIP             2
#define MG_EVT_RESET            3        /* PCC re-closed                    */
#define MG_EVT_SYNC_STARTED     4
#define MG_EVT_LOCKOUT          5
#define MG_EVT_MANUAL_OPEN      6

/* ------------------------------------------------------------------ */
/* fault_sim -> protection_relay                                       */
/* ------------------------------------------------------------------ */
typedef struct {
    uint16_t type;              /* MG_MSG_*                             */
    uint16_t version;           /* MG_PROTO_VERSION                     */
    uint32_t seq;               /* monotonically increasing frame id    */
    uint64_t t_sample_cycles;   /* ClockCycles() when sample was taken  */
    double   frequency_hz;      /* utility side of the PCC              */
    double   voltage_v;
    double   rocof_hz_s;
    double   pv_pct;            /* PV output, % of rating (0..100)      */
    uint32_t scenario;          /* scenario_t (informational)           */
    uint32_t cpu_hogs;          /* # of active CPU hog threads          */
} grid_telemetry_msg_t;

/* ------------------------------------------------------------------ */
/* protection_relay -> /dev/microgrid  (binary write, exact size)      */
/* ------------------------------------------------------------------ */
#define MG_STATE_MAGIC          0x3253474Du   /* "MGS2" little-endian */

typedef struct {
    uint32_t magic;             /* MG_STATE_MAGIC                       */
    uint16_t version;           /* MG_PROTO_VERSION                     */
    uint16_t size;              /* sizeof(grid_state_t)                 */

    /* Latest telemetry (utility side of the PCC) */
    uint32_t seq;
    uint32_t scenario;
    double   frequency_hz;
    double   voltage_v;
    double   rocof_hz_s;
    double   pv_pct;

    /* Switchgear / protection state */
    uint32_t pcc_breaker;       /* pcc_state_t  */
    uint32_t critical_load;     /* load_state_t - hospital              */
    uint32_t ev_load;           /* load_state_t - non-critical EV bank  */
    uint32_t protection;        /* prot_state_t */

    /* Trip statistics */
    uint32_t trip_count;
    uint32_t last_trip_cause;   /* MG_CAUSE_* bitmask                   */
    double   last_trip_us;      /* sample timestamp -> breaker actuated */
    double   last_decision_us;  /* MsgReceive return -> breaker actuated*/

    /* IPC determinism statistics (sample -> reply-ready) */
    double   ipc_lat_last_us;
    double   ipc_lat_avg_us;    /* EWMA, alpha = 1/64                   */
    double   ipc_lat_max_us;    /* since last re-close                  */
    uint64_t frames_rx;

    uint64_t t_mono_ns;         /* relay CLOCK_MONOTONIC at publish     */
    uint32_t cpu_hogs;
    uint32_t relay_priority;
    uint32_t flags;             /* MG_FLAG_*                            */
    uint32_t sync_state;        /* sync_state_t                         */

    /* Island (bus) side of the PCC and synchroscope */
    double   island_f_hz;
    double   island_v_v;
    double   dtheta_deg;        /* utility - island phase, (-180, 180]  */

    /* Trip timing */
    double   last_clearing_ms;  /* pickup -> trip (0 = instantaneous)   */
    uint64_t last_trip_t_ns;    /* relay CLOCK_MONOTONIC at trip        */

    uint32_t pickup_mask;       /* stages currently picked up           */
    uint32_t reclose_count;
    uint32_t lockout_count;
    uint32_t last_lockout_reason; /* MG_LOCK_* bitmask                  */

    float    pickup_progress[MG_NUM_STAGES]; /* 0..1 of clearing time   */
    uint32_t lat_hist[MG_LAT_BUCKETS];
    float    island_rocof_hz_s; /* d(island_f)/dt, 5 ms filter (bus RoCoF) */
} grid_state_t;

/* ------------------------------------------------------------------ */
/* protection_relay -> fault_sim                                       */
/* ------------------------------------------------------------------ */
typedef struct {
    int32_t      status;        /* MG_OK / MG_ERR_*                     */
    uint32_t     event;         /* MG_EVT_*                             */
    grid_state_t state;         /* full state after processing          */
} grid_relay_reply_t;

/* ------------------------------------------------------------------ */
/* Compile-time ABI guards                                             */
/* ------------------------------------------------------------------ */
_Static_assert(sizeof(grid_telemetry_msg_t) == 56, "telemetry ABI changed");
_Static_assert(sizeof(grid_state_t) == 320, "grid_state_t ABI changed");

/* ------------------------------------------------------------------ */
/* String helpers (header-only, used by all three binaries)            */
/* ------------------------------------------------------------------ */
static inline const char *mg_pcc_str(uint32_t s)
{
    return (s == PCC_OPEN_ISLANDED) ? "OPEN_ISLANDED" : "CLOSED";
}

static inline const char *mg_load_str(uint32_t s)
{
    return (s == LOAD_SHED) ? "SHED" : "ENERGIZED";
}

static inline const char *mg_prot_str(uint32_t s)
{
    switch (s) {
    case PROT_WARNING:  return "WARNING";
    case PROT_TRIPPED:  return "TRIPPED";
    case PROT_ISLANDED: return "ISLANDED";
    default:            return "NORMAL";
    }
}

static inline const char *mg_sync_str(uint32_t s)
{
    switch (s) {
    case SYNC_WAITING: return "WAITING";
    case SYNC_SYNCING: return "SYNCING";
    default:           return "IDLE";
    }
}

static inline const char *mg_scn_str(uint32_t s)
{
    switch (s) {
    case SCN_SOLAR_SAG: return "SOLAR_SAG";
    case SCN_BLACKOUT:  return "UTILITY_BLACKOUT";
    case SCN_OVERFREQ:  return "OVERFREQ_SURGE";
    case SCN_SWELL:     return "VOLTAGE_SWELL";
    case SCN_CUSTOM:    return "CUSTOM";
    default:            return "NORMAL";
    }
}

static inline const char *mg_stage_str(unsigned stage)
{
    static const char *const names[MG_NUM_STAGES] = {
        "UF_FAST", "UV_FAST", "ROCOF", "UF1", "OF1", "OF2", "OV1", "OV2"
    };
    return (stage < MG_NUM_STAGES) ? names[stage] : "?";
}

static inline unsigned mg_lat_bucket(double us)
{
    unsigned i = 0;
    while (i < MG_LAT_EDGES && us >= mg_lat_edges_us[i]) {
        i++;
    }
    return i;
}

#endif /* MICROGRID_H */
