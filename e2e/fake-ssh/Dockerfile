# The SSH side of the stand-in for GitHub in the end-to-end test: an OpenSSH
# server that answers git's two services, and nothing else, for the
# repositories the fake GitHub keeps (e2e/fake-ado/server.ts). It runs beside
# the fake, on its repositories. Built on the control image, which has git.
ARG BASE=localhost/copilot-factory/control:dev
FROM ${BASE}
USER root
# "git" is the user GitHub's SSH takes; here it is another name for the user the server runs as.
RUN apt-get update && apt-get install -y --no-install-recommends openssh-server && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /run/sshd \
  && useradd --non-unique --uid 1000 --gid 1000 --no-create-home --home-dir /home/node --shell /bin/sh git \
  && usermod --password '*' git
COPY sshd_config serve.sh /fake-ssh/
USER node
# The server wants its host key readable by itself alone, which a mounted Secret is not: it gets a copy.
CMD ["/bin/sh", "-c", "install -m 600 /ssh/host_key /tmp/host_key && exec /usr/sbin/sshd -D -e -f /fake-ssh/sshd_config -h /tmp/host_key"]
