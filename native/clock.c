// The simulated clock of a child process: every wall and monotonic read is shifted by the offset in $GROSZ_CLOCK
// (an 8-byte file mapped by all processes of a world), so one write moves time for the whole world at once.
// Event-loop waits are cut into short slices: a loop that sleeps "30 s" sees a jump within SLICE_MS.
// macOS: DYLD_INSERT_LIBRARIES; Linux: LD_PRELOAD. Programs that read the clock through the vDSO (Go on Linux) escape it.
#define _GNU_SOURCE
#include <fcntl.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdlib.h>
#include <sys/mman.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

#define SLICE_MS 5

static _Atomic int64_t zero;
static _Atomic int64_t *offset = &zero;

__attribute__((constructor)) static void map_offset(void) {
  const char *path = getenv("GROSZ_CLOCK");
  int fd = path ? open(path, O_RDONLY) : -1;
  if (fd < 0) return;
  void *p = mmap(NULL, sizeof(int64_t), PROT_READ, MAP_SHARED, fd, 0);
  close(fd);
  if (p != MAP_FAILED) offset = p;
}

static void shift(struct timespec *ts) {
  int64_t ns = ts->tv_sec * 1000000000LL + ts->tv_nsec + atomic_load_explicit(offset, memory_order_relaxed);
  ts->tv_sec = ns / 1000000000LL;
  ts->tv_nsec = ns % 1000000000LL;
}

static int shifted(clockid_t id) {
#ifdef __APPLE__
  return id == CLOCK_REALTIME || id == CLOCK_MONOTONIC || id == CLOCK_MONOTONIC_RAW || id == CLOCK_UPTIME_RAW ||
         id == CLOCK_MONOTONIC_RAW_APPROX || id == CLOCK_UPTIME_RAW_APPROX;
#else
  return id == CLOCK_REALTIME || id == CLOCK_REALTIME_COARSE || id == CLOCK_MONOTONIC || id == CLOCK_MONOTONIC_RAW ||
         id == CLOCK_MONOTONIC_COARSE || id == CLOCK_BOOTTIME;
#endif
}

#ifdef __APPLE__
#include <mach/mach_time.h>
#include <sys/event.h>

static int sim_clock_gettime(clockid_t id, struct timespec *ts) {
  int r = clock_gettime(id, ts);
  if (r == 0 && shifted(id)) shift(ts);
  return r;
}

static uint64_t sim_clock_gettime_nsec_np(clockid_t id) {
  uint64_t ns = clock_gettime_nsec_np(id);
  return shifted(id) ? ns + (uint64_t)atomic_load_explicit(offset, memory_order_relaxed) : ns;
}

// Node's event loop counts its timers with this one, in ticks rather than nanoseconds.
static uint64_t sim_mach_continuous_time(void) {
  static mach_timebase_info_data_t base;
  if (base.numer == 0) mach_timebase_info(&base);
  return mach_continuous_time() + (uint64_t)((__int128)atomic_load_explicit(offset, memory_order_relaxed) * base.denom / base.numer);
}

static int sim_gettimeofday(struct timeval *tv, void *tz) {
  int r = gettimeofday(tv, tz);
  if (r == 0 && tv) {
    struct timespec ts = {tv->tv_sec, tv->tv_usec * 1000};
    shift(&ts);
    tv->tv_sec = ts.tv_sec;
    tv->tv_usec = (suseconds_t)(ts.tv_nsec / 1000);
  }
  return r;
}

static time_t sim_time(time_t *out) {
  struct timespec ts;
  sim_clock_gettime(CLOCK_REALTIME, &ts);
  if (out) *out = ts.tv_sec;
  return ts.tv_sec;
}

static const struct timespec *slice(const struct timespec *t, struct timespec *buf) {
  if (!t || (t->tv_sec == 0 && t->tv_nsec <= SLICE_MS * 1000000L)) return t;
  *buf = (struct timespec){0, SLICE_MS * 1000000L};
  return buf;
}

static int sim_kevent(int kq, const struct kevent *in, int nin, struct kevent *out, int nout, const struct timespec *t) {
  struct timespec buf;
  return kevent(kq, in, nin, out, nout, slice(t, &buf));
}

static int sim_kevent64(int kq, const struct kevent64_s *in, int nin, struct kevent64_s *out, int nout, unsigned flags,
                        const struct timespec *t) {
  struct timespec buf;
  return kevent64(kq, in, nin, out, nout, flags, slice(t, &buf));
}

#define INTERPOSE(mine, theirs)                                                                                      \
  __attribute__((used)) static struct { const void *a, *b; } interpose_##theirs __attribute__((section("__DATA,__interpose"))) = \
      {(const void *)(uintptr_t)&mine, (const void *)(uintptr_t)&theirs}
INTERPOSE(sim_clock_gettime, clock_gettime);
INTERPOSE(sim_clock_gettime_nsec_np, clock_gettime_nsec_np);
INTERPOSE(sim_mach_continuous_time, mach_continuous_time);
INTERPOSE(sim_gettimeofday, gettimeofday);
INTERPOSE(sim_time, time);
INTERPOSE(sim_kevent, kevent);
INTERPOSE(sim_kevent64, kevent64);

#else
#include <sys/epoll.h>
#include <sys/syscall.h>

int clock_gettime(clockid_t id, struct timespec *ts) {
  int r = (int)syscall(SYS_clock_gettime, id, ts);
  if (r == 0 && shifted(id)) shift(ts);
  return r;
}

int gettimeofday(struct timeval *restrict tv, void *restrict tz) {
  struct timespec ts;
  (void)tz;
  clock_gettime(CLOCK_REALTIME, &ts);
  tv->tv_sec = ts.tv_sec;
  tv->tv_usec = ts.tv_nsec / 1000;
  return 0;
}

time_t time(time_t *out) {
  struct timespec ts;
  clock_gettime(CLOCK_REALTIME, &ts);
  if (out) *out = ts.tv_sec;
  return ts.tv_sec;
}

int epoll_pwait(int ep, struct epoll_event *ev, int n, int ms, const sigset_t *mask) {
  return (int)syscall(SYS_epoll_pwait, ep, ev, n, ms > SLICE_MS ? SLICE_MS : ms, mask, 8);
}

int epoll_wait(int ep, struct epoll_event *ev, int n, int ms) { return epoll_pwait(ep, ev, n, ms, NULL); }
#endif
