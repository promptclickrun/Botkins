// Used only by overhead.mjs to sample the three disposable Rust processes.
// A process CPU clock includes all threads, including ones that exit in the
// middle of an observation. No profiler runs in the program under test.
#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <inttypes.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <time.h>
#include <unistd.h>

int main(int argc, char **argv) {
    if (argc != 4) return 1;
    int64_t values[3];
    for (int i = 0; i < 3; ++i) {
        char *end;
        errno = 0;
        long pid = strtol(argv[i + 1], &end, 10);
        if (errno || *end || pid <= 0 || pid > INT_MAX) return 2;
        clockid_t clock;
        struct timespec now;
        if (clock_getcpuclockid((pid_t)pid, &clock) || clock_gettime(clock, &now)) return 3;
        values[i] = (int64_t)now.tv_sec * INT64_C(1000000000) + now.tv_nsec;
    }
    for (int i = 0; i < 3; ++i) printf("%" PRId64 "\n", values[i]);
    return 0;
}
