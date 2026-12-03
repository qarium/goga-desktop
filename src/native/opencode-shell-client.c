/* Executable selected as OpenCode's shell on macOS. This program never
 * executes a command itself. It only moves bounded stdio via the per-session
 * private socket; a disconnected or unapproved call fails closed. */
#include <arpa/inet.h>
#include <errno.h>
#include <limits.h>
#include <signal.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

enum { denied = 125, command_limit = 16384, frame_limit = 2 * 1024 * 1024 };

static int read_exact(int fd, void *buffer, size_t bytes) {
  unsigned char *buf = buffer;
  while (bytes != 0) {
    ssize_t n = read(fd, buf, bytes);
    if (n < 0 && errno == EINTR) continue;
    if (n <= 0) return -1;
    buf += n;
    bytes -= (size_t)n;
  }
  return 0;
}

static int write_exact(int fd, const void *buffer, size_t bytes) {
  const unsigned char *buf = buffer;
  while (bytes != 0) {
    ssize_t n = write(fd, buf, bytes);
    if (n < 0 && errno == EINTR) continue;
    if (n <= 0) return -1;
    buf += n;
    bytes -= (size_t)n;
  }
  return 0;
}

int main(int argc, char **argv) {
  const char *target = getenv("GOGA_OPENCODE_SHELL_SOCKET");
  const char *workspace = getenv("GOGA_OPENCODE_SHELL_CWD");
  char cwd[PATH_MAX];
  struct sockaddr_un address = {0};
  if (argc != 3 || strcmp(argv[1], "-c") != 0 || target == NULL ||
      target[0] != '/' || strlen(target) >= sizeof(address.sun_path) ||
      workspace == NULL || getcwd(cwd, sizeof(cwd)) == NULL ||
      strcmp(workspace, cwd) != 0)
    return denied;
  size_t bytes = strlen(argv[2]);
  if (bytes == 0 || bytes > command_limit) return denied;
  address.sun_family = AF_UNIX;
  memcpy(address.sun_path, target, strlen(target) + 1);
  address.sun_len = SUN_LEN(&address);
  (void)signal(SIGPIPE, SIG_IGN);
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) return denied;
  if (connect(fd, (const struct sockaddr *)&address, address.sun_len) != 0) return denied;
  uint32_t size = htonl((uint32_t)bytes);
  if (write_exact(fd, &size, sizeof(size)) != 0 ||
      write_exact(fd, argv[2], bytes) != 0)
    return denied;

  size_t total = 0;
  for (;;) {
    unsigned char type;
    if (read_exact(fd, &type, sizeof(type)) != 0 ||
        read_exact(fd, &size, sizeof(size)) != 0)
      return denied;
    uint32_t length = ntohl(size);
    if (type == 3) {
      unsigned char code;
      return length == 1 && read_exact(fd, &code, 1) == 0 ? code : denied;
    }
    if ((type != 1 && type != 2) || length == 0 || length > frame_limit - total)
      return denied;
    total += length;
    while (length != 0) {
      unsigned char buf[8192];
      size_t slice = length > sizeof(buf) ? sizeof(buf) : length;
      if (read_exact(fd, buf, slice) != 0 ||
          write_exact(type == 1 ? STDOUT_FILENO : STDERR_FILENO, buf, slice) != 0)
        return denied;
      length -= (uint32_t)slice;
    }
  }
}
