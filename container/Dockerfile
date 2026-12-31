# Moguri without a window, for paired computers. See docs/headless-host.md.
# The base, the npm packages (package-lock.json) and the Debian packages (one day's archive) are pinned, so the same commit builds the same contents.
FROM node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS base
ARG DEBIAN_SNAPSHOT=20261215T000000Z
RUN rm -f /etc/apt/sources.list.d/* \
 && printf 'deb http://snapshot.debian.org/archive/debian/%s bookworm main\ndeb http://snapshot.debian.org/archive/debian/%s bookworm-updates main\ndeb http://snapshot.debian.org/archive/debian-security/%s bookworm-security main\n' "$DEBIAN_SNAPSHOT" "$DEBIAN_SNAPSHOT" "$DEBIAN_SNAPSHOT" > /etc/apt/sources.list \
 && printf 'Acquire::Check-Valid-Until "false";\nAcquire::Retries "5";\n' > /etc/apt/apt.conf.d/99snapshot

FROM base AS build
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends python3 make g++ ca-certificates git
WORKDIR /opt/moguri
COPY package.json package-lock.json ./
COPY scripts ./scripts
COPY bin ./bin
# Built beforehand with `npm run build`; it is the same on every platform.
COPY dist ./dist
RUN --mount=type=secret,id=npm_token,required=true sh -c '\
  printf "@moguri-dev:registry=https://npm.pkg.github.com\n//npm.pkg.github.com/:_authToken=%s\n" "$(cat /run/secrets/npm_token)" > /tmp/npmrc \
  && NPM_CONFIG_USERCONFIG=/tmp/npmrc npm ci --omit=dev --no-fund --no-audit --no-progress; status=$?; rm -f /tmp/npmrc; exit $status'

FROM base
RUN apt-get update -qq \
 && apt-get install -y -qq --no-install-recommends ca-certificates git openssh-client ripgrep dbus gnome-keyring tini procps \
 # A plain copy drops the file capability that keeps the keyring from starting in a container without IPC_LOCK.
 && cp /usr/bin/gnome-keyring-daemon /tmp/keyring && mv /tmp/keyring /usr/bin/gnome-keyring-daemon \
 # Installing D-Bus writes a random machine ID, which every container would share. The entrypoint makes one per container instead.
 && rm -f /etc/machine-id /var/lib/dbus/machine-id && ln -s /tmp/moguri-machine-id /etc/machine-id && ln -s /tmp/moguri-machine-id /var/lib/dbus/machine-id \
 && rm -rf /var/lib/apt/lists/* /var/log/* /var/cache/ldconfig/aux-cache /var/cache/fontconfig/* /var/cache/debconf/*-old /var/lib/dpkg/*-old /tmp/*
COPY --from=build /opt/moguri /opt/moguri
COPY container/entrypoint.sh /usr/local/bin/moguri-host
RUN ln -s /opt/moguri/bin/moguri-serve.mjs /usr/local/bin/moguri-serve && install -d -o node -g node -m 700 /home/node/projects
ENV MOGURI_CONTAINER=1
USER node
WORKDIR /home/node
VOLUME ["/home/node"]
EXPOSE 47841
# Without a credential a running host answers 401.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s CMD ["node", "-e", "fetch('http://127.0.0.1:47841/v1/health').then((r)=>process.exit(r.status===401?0:1),()=>process.exit(1))"]
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/moguri-host"]
