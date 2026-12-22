#include <errno.h>
#include <netinet/in.h>
#include <sys/socket.h>

#ifdef BENCH_LOOPBACK
#include <crt_externs.h>
#include <fcntl.h>
#include <libproc.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

// macOS won't execute setuid ps in the sandbox. Record only the supervised
// executable's own role arguments, never another process's environment.
__attribute__((constructor))
static void role_arguments(void) {
    const char *root = getenv("BK_BENCH_ROLE_ROOT");
    const char *binary = getenv("BK_BENCH_ROLE_EXE");
    if (!root || !binary || !getenv("BOTKINS_SUPERVISED")) return;
    int n = *_NSGetArgc();
    char **a = *_NSGetArgv();
    char path[PROC_PIDPATHINFO_MAXSIZE];
    if (n < 7 || n > 11 || proc_pidpath(getpid(), path, sizeof(path)) <= 0 ||
        strcmp(path, binary) || strcmp(a[0], binary) || strcmp(a[1], "--root") ||
        strcmp(a[2], root) || strcmp(a[3], "role") ||
        (strcmp(a[4], "workspace") && strcmp(a[4], "harness") && strcmp(a[4], "link")) ||
        strcmp(a[5], "--key-source") || strcmp(a[6], "file")) return;
    for (int i = 7; i < n; i++) {
        if (strcmp(a[i], "--trial") && strcmp(a[i], "--link-port") && strcmp(a[i], "--incomplete")
            && (strlen(a[i]) > 5 || !*a[i] || strspn(a[i], "0123456789") != strlen(a[i]))) return;
    }
    int size = snprintf(path, sizeof(path), "%s/.role-%d-%d", root, getppid(), getpid());
    if (size <= 0 || (size_t)size >= sizeof(path)) return;
    int fd = open(path, O_WRONLY | O_CLOEXEC | O_CREAT | O_EXCL, 0600);
    if (fd < 0) return;
    FILE *out = fdopen(fd, "w");
    if (out) {
        for (int i = 0; i < n; i++) fprintf(out, "%s%s", i ? " " : "", a[i]);
        fputc('\n', out);
        fclose(out);
        return;
    }
    close(fd);
}

// Neither host exposes a loopback-only Link bind. Narrow wildcard binds in
// the benchmark process tree; the sandbox independently restricts egress.
static int loopback_bind(int fd, const struct sockaddr *addr, socklen_t len) {
    if (addr && addr->sa_family == AF_INET && len == sizeof(struct sockaddr_in)) {
        struct sockaddr_in local = *(const struct sockaddr_in *)addr;
        if (local.sin_addr.s_addr == INADDR_ANY) local.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
        if ((ntohl(local.sin_addr.s_addr) >> 24) == 127) {
            return bind(fd, (const struct sockaddr *)&local, len);
        }
    } else if (addr && addr->sa_family == AF_INET6 && len == sizeof(struct sockaddr_in6)) {
        struct sockaddr_in6 local = *(const struct sockaddr_in6 *)addr;
        if (IN6_IS_ADDR_UNSPECIFIED(&local.sin6_addr)) local.sin6_addr = in6addr_loopback;
        if (IN6_IS_ADDR_LOOPBACK(&local.sin6_addr)) {
            return bind(fd, (const struct sockaddr *)&local, len);
        }
    } else {
        return bind(fd, addr, len);
    }
    errno = EACCES;
    return -1;
}

__attribute__((used, section("__DATA,__interpose")))
static const struct { const void *replacement, *original; } binding = {
    (const void *)loopback_bind, (const void *)bind
};

#else

#include <inttypes.h>
#include <libproc.h>
#include <mach/mach_time.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <unistd.h>

static struct stat engine;
static int check_engine;
static mach_timebase_info_data_t timebase;

// proc_pid_rusage gives absolute Mach ticks. Convert cumulative counters before
// subtracting samples, widening the product so a long-running process is safe.
static uint64_t cpu_ns(uint64_t ticks) {
    return (uint64_t)((__uint128_t)ticks * timebase.numer / timebase.denom);
}

static void sample(pid_t pid, pid_t parent, int in_engine) {
    struct rusage_info_v4 use;
    struct proc_bsdinfo identity;
    if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &identity, sizeof(identity)) != (int)sizeof(identity) ||
        (parent && identity.pbi_ppid != (uint32_t)parent) ||
        proc_pid_rusage(pid, RUSAGE_INFO_V4, (rusage_info_t *)&use) != 0) {
        puts("unavailable");
        return;
    }

    int exact = 0;
    if (check_engine && !in_engine) {
        char path[PROC_PIDPATHINFO_MAXSIZE];
        struct stat exe;
        if (proc_pidpath(pid, path, sizeof(path)) <= 0 || stat(path, &exe) != 0) {
            puts("unavailable");
            return;
        }
        exact = exe.st_dev == engine.st_dev && exe.st_ino == engine.st_ino;
    }
    in_engine |= exact;
    printf("%d %d %" PRIu64 " %d %d %" PRIu64 " %" PRIu64 " %" PRIu64
           " %" PRIu64 " %" PRIu64 " %" PRIu64 " %" PRIu64 " %" PRIu64 "\n",
           pid, parent, use.ri_proc_start_abstime, in_engine, exact,
           use.ri_resident_size, cpu_ns(use.ri_user_time), cpu_ns(use.ri_system_time), use.ri_diskio_bytesread,
           use.ri_diskio_byteswritten, use.ri_pkg_idle_wkups, use.ri_interrupt_wkups, use.ri_phys_footprint);

    pid_t children[256] = {0};
    int count = proc_listchildpids(pid, children, sizeof(children));
    if (count < 0 || children[255]) puts("unavailable");
    for (size_t i = 0; i < sizeof(children) / sizeof(*children) && children[i]; i++) {
        sample(children[i], pid, in_engine);
    }
}

// Optional diagnostic for a window profile. This is private residency by VM
// tag, a breakdown for investigating allocations, never the footprint metric.
static int regions(pid_t pid) {
    uint64_t addr = 0, pages[257] = {0};
    unsigned count = 0;
    while (count < 100000) {
        struct proc_regioninfo r;
        if (proc_pidinfo(pid, PROC_PIDREGIONINFO, addr, &r, sizeof(r)) != (int)sizeof(r)) break;
        if (r.pri_address < addr || !r.pri_size || r.pri_address + r.pri_size <= addr) return 2;
        addr = r.pri_address + r.pri_size;
        ++count;
        if (!(r.pri_flags & PROC_REGION_SUBMAP)) {
            pages[r.pri_user_tag < 256 ? r.pri_user_tag : 256] += r.pri_private_pages_resident;
        }
    }
    if (!count || count == 100000) return 2;
    puts("vm_tag private_resident_bytes");
    for (unsigned tag = 0; tag <= 256; ++tag) {
        if (pages[tag]) printf("%u %" PRIu64 "\n", tag, pages[tag] * (uint64_t)getpagesize());
    }
    return 0;
}

int main(int argc, char **argv) {
    if (argc != 2 && argc != 3) return 2;
    if (mach_timebase_info(&timebase) != KERN_SUCCESS || timebase.denom == 0) return 2;
    char *end;
    long root = strtol(argv[1], &end, 10);
    if (*end || root <= 1 || root > INT32_MAX) return 2;
    if (argc == 3 && strcmp(argv[2], "--regions") == 0) return regions((pid_t)root);
    if (argc == 3 && stat(argv[2], &engine) != 0) return 2;
    check_engine = argc == 3;
    sample((pid_t)root, getppid(), 0);
    return 0;
}

#endif
