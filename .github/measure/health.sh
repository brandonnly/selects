#!/usr/bin/env bash
# Measurement only, never merged: today's HEALTHCHECK against the new one.
set -uo pipefail
now() { local u _; read -r u _ </proc/uptime; echo $(( 10#${u/./} * 10 )); }
D=${D:-docker}

ready() { # image, port, extra flags: ms from `docker run` to the first 200 and to healthy
  local image=$1 port=$2 name=m-$RANDOM$RANDOM t up= healthy= log; shift 2
  t=$(now)
  $D run -d --name $name -p 127.0.0.1:$port:3000 "$@" $image >/dev/null || { echo "run failed"; return; }
  while [ $(( $(now) - t )) -lt 70000 ]; do
    [ -n "$up" ] || { [ "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$port/api/health)" = 200 ] && up=$(( $(now) - t )); }
    s=$($D inspect -f '{{.State.Health.Status}}' $name)
    [ "$s" = healthy ] && { healthy=$(( $(now) - t )); break; }
    sleep 0.05
  done
  log=$($D inspect $name | jq -r '.[0].State | (.StartedAt|sub("\\.[0-9]+Z";"Z")) as $s | "checks=\(.Health.Log|length) first_exit=\(.Health.Log[0].ExitCode)"')
  echo "app up ${up:-never} ms, healthy ${healthy:-never} ms, $log"
  $D rm -f -v $name >/dev/null
}

case $1 in
mutant)
  t=$2
  printf 'FROM selects:after\nHEALTHCHECK --interval=30s --start-interval=1s CMD ["true"]\n' | docker build -q -t selects:always-ok - >/dev/null
  printf 'FROM selects:after\nHEALTHCHECK --interval=30s --start-interval=1s CMD ["false"]\n' | docker build -q -t selects:always-bad - >/dev/null
  if .github/scripts/smoke-test-image.sh selects:$t >/tmp/m 2>&1; then echo "MUTANT $t: PASSED (bad)"; else echo "MUTANT $t: failed as it should: $(grep error /tmp/m | tail -1 | sed 's/::error:://')"; fi
  ;;
host)
  $D version -f 'client {{.Client.Version}} server {{.Server.Version}}'; cat /proc/loadavg
  for i in 1 2 3 4 5; do for v in before after; do echo "HOST round $i $v: $(ready selects:$v 3100)"; done; done
  ;;
conditions)
  echo "as 99:100, read-only: $(ready selects:after 3100 --user 99:100 --read-only --tmpfs /data:uid=99,gid=100 --tmpfs /tmp)"
  echo "read-only, no writable /tmp: $(ready selects:after 3100 --read-only)"
  echo "IPv6 off: $(ready selects:after 3100 --sysctl net.ipv6.conf.all.disable_ipv6=1 --sysctl net.ipv6.conf.default.disable_ipv6=1)"
  echo "password: $(ready selects:after 3100 --env SELECTS_PASSWORD=x)"
  echo "empty PORT: $(ready selects:after 3100 --env PORT=)"
  $D run -d --name p4 --env PORT=4000 selects:after >/dev/null; sleep 3; echo "PORT=4000: $($D inspect -f '{{.State.Health.Status}}' p4)"; $D rm -fv p4 >/dev/null
  echo "one CPU at 0.25: before $(ready selects:before 3100 --cpus 0.25)"
  echo "one CPU at 0.25: after $(ready selects:after 3100 --cpus 0.25)"
  ;;
cpu)
  for i in 1; do for v in none before after; do
    img=selects:$v; flags=(--health-interval 1s --health-start-interval 1s); [ $v = none ] && { img=selects:after; flags=(--no-healthcheck); }
    $D run -d --name cpu "${flags[@]}" $img >/dev/null; sleep 4
    id=$($D inspect -f '{{.Id}}' cpu); cg=$(find /sys/fs/cgroup -type d -name "*$id*" | head -1)
    a=$(awk '/usage_usec/{print $2}' $cg/cpu.stat); n1=$(now); sleep 20; b=$(awk '/usage_usec/{print $2}' $cg/cpu.stat)
    echo "CPU round $i $v: $(( (b - a) / 20 )) us per second of container CPU, memory.peak $(( $(cat $cg/memory.peak) / 1048576 )) MB"
    $D rm -fv cpu >/dev/null
  done; done
  # The check's own process, without what Docker spends on starting it.
  $D run -d --name own --no-healthcheck selects:after >/dev/null; sleep 3
  for v in before after before after; do
    $D image inspect selects:$v | jq -r '.[0].Config.Healthcheck.Test[-1]' > /tmp/check
    b="bash -c"; [ $v = before ] && b="bun -e"
    echo "OWN $v, user+system seconds for 50 checks: $($D exec -e C="$(cat /tmp/check)" own bash -c "TIMEFORMAT='%U %S'; time (for i in {1..50}; do $b \"\$C\" || echo failed; done)" 2>&1 | tr '\n' ' ')"
  done
  $D rm -fv own >/dev/null
  ;;
engine) # an older or newer Docker, inside a container of its own
  v=$2 port=$3 rounds=$4
  docker run -d --privileged --name dind-$v -e DOCKER_TLS_CERTDIR= -v "$PWD:/src:ro" docker:$v-dind >/dev/null
  for _ in $(seq 90); do docker exec dind-$v docker info >/dev/null 2>&1 && break; sleep 1; done
  docker save selects:before selects:after | docker exec -i dind-$v docker load >/dev/null
  echo "ENGINE $v: $(docker exec dind-$v docker version -f 'server {{.Server.Version}}')"
  for i in $(seq $rounds); do for w in before after; do
    docker exec dind-$v sh -c "docker run -d --name sel selects:$w >/dev/null" || { echo "ENGINE $v $w: did not start"; docker logs dind-$v 2>&1 | tail -5; continue; }
    t=$(now); r=never
    while [ $(( $(now) - t )) -lt 70000 ]; do
      [ "$(docker exec dind-$v docker inspect -f '{{.State.Health.Status}}' sel)" = healthy ] && { r=$(( $(now) - t )); break; }; sleep 0.1
    done
    echo "ENGINE $v round $i $w: healthy $r ms after docker run returned"
    docker exec dind-$v docker rm -fv sel >/dev/null
  done; done
  docker rm -fv dind-$v >/dev/null
  ;;
engine-build)
  v=$2
  docker run -d --privileged --name dind-$v -e DOCKER_TLS_CERTDIR= -v "$PWD:/src:ro" docker:$v-dind >/dev/null
  for _ in $(seq 90); do docker exec dind-$v docker info >/dev/null 2>&1 && break; sleep 1; done
  for f in Dockerfile.before Dockerfile; do
    if docker exec -e DOCKER_BUILDKIT=1 dind-$v docker build -q -f /src/$f /src >/tmp/b-$v 2>&1; then echo "BUILD on $v, BuildKit, $f: ok"; else echo "BUILD on $v, BuildKit, $f: FAILED $(tail -c 300 /tmp/b-$v)"; fi
    if docker exec -e DOCKER_BUILDKIT=0 dind-$v docker build -q -f /src/$f /src >/tmp/b-$v 2>&1; then echo "BUILD on $v, legacy, $f: ok"; else echo "BUILD on $v, legacy, $f: FAILED $(tail -c 300 /tmp/b-$v)"; fi
  done
  docker rm -fv dind-$v >/dev/null
  ;;
podman)
  podman --version
  for w in before after; do
    f=Dockerfile; [ $w = before ] && f=Dockerfile.before
    podman build --format docker -q -t sel-$w -f $f . >/dev/null
    podman run -d --name pm-$w sel-$w >/dev/null; t=$(now); r=never
    while [ $(( $(now) - t )) -lt 45000 ]; do [ "$(podman inspect -f '{{.State.Health.Status}}' pm-$w)" = healthy ] && { r=$(( $(now) - t )); break; }; sleep 0.1; done
    echo "PODMAN $w: healthy $r ms, $(podman inspect pm-$w | jq -c '.[0].Config.Healthcheck | del(.Test)')"
    podman healthcheck run pm-$w; echo "PODMAN $w: healthcheck run exit $?"
  done
  ;;
old-podman) # version, Dockerfile
  if docker run --rm --privileged -v "$PWD:/src:ro" quay.io/podman/stable:$2 podman build --format docker -q --build-arg BUN_IMAGE="docker.io/$(sed -n "s/^ARG BUN_IMAGE=//p" Dockerfile)" -f /src/$3 /src >/tmp/op 2>&1; then echo "OLDPODMAN $2 whole $3: ok"; else echo "OLDPODMAN $2 whole $3: FAILED $(tail -c 300 /tmp/op | tr '\n' ' ')"; fi
  ;;
parse-podman)
  mkdir /tmp/mini; for f in Dockerfile.before Dockerfile; do { echo 'FROM docker.io/library/busybox'; sed -n '/^HEALTHCHECK/,/\]$/p' $f; } > /tmp/mini/$f; done; cat /tmp/mini/Dockerfile
  for f in Dockerfile.before Dockerfile; do
    if docker run --rm --privileged -v /tmp/mini:/src:ro quay.io/podman/stable:$2 podman build --format docker -q -f /src/$f /src >/tmp/op 2>&1; then echo "OLDPODMAN $2 only HEALTHCHECK $f: ok"; else echo "OLDPODMAN $2 only HEALTHCHECK $f: FAILED $(tail -c 200 /tmp/op | tr '\n' ' ')"; fi
  done
  ;;
esac
