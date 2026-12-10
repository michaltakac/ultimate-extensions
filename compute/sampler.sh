# One machine's sampler (compute extension). The server prepends IV, ONCE, JOBS, LOCK and DISKS and pipes this to
# `bash -s`, locally or over ssh. Output lines:
#   S <epoch> <cpu%> <cores> <memTotalKB> <memAvailKB> | <nvidia-smi csv: name,util,memUsed,memTotal,temp,power> | <path size avail>;...
#   L <gpu lock holders, one per `;` (shared GPU jobs share it), spaces as _, or ->, then JB / key=value blocks of `systemctl --user show` / JE   (every 6th sample, and ONCE)
# While running (ONCE=0) it samples every IV seconds until its stdin ends. Keep `main` the last line: bash reads this
# script from the same stdin, which then stays open only to say when to stop.
export PATH=/usr/lib/wsl/lib:$PATH
stat() { read -r _ u n s i w q sq st _ < /proc/stat; echo "$((u + n + s + q + sq + st)) $((i + w))"; }
sample() {
  read -r b2 i2 <<<"$(stat)"
  cpu=$(( (b2 - b1) * 1000 / (b2 - b1 + i2 - i1 + 1) ))
  b1=$b2; i1=$i2
  mem=$(awk '/^MemTotal/{t=$2}/^MemAvailable/{a=$2}END{print t, a}' /proc/meminfo)
  gpu=$(command -v nvidia-smi >/dev/null && nvidia-smi --query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw --format=csv,noheader,nounits 2>/dev/null | head -1)
  disks=""
  for d in $DISKS; do disks="$disks$(df -B1 --output=size,avail "$d" 2>/dev/null | tail -1 | awk -v p="$d" '{print p, $1, $2}');"; done
  echo "S $(date +%s) $cpu $(nproc) $mem | $gpu | $disks"
}
jobs() {
  [ -n "$JOBS" ] || return 0
  units=$(systemctl --user list-units "$JOBS" --type=service --all --no-legend --plain 2>/dev/null | awk '{print $1}')
  if [ -n "$LOCK" ]; then
    if flock -n "$LOCK" true 2>/dev/null; then echo "L -"; else echo "L $(head -c 600 "${LOCK%.lock}.holder" 2>/dev/null | tr -s ' ' '_' | paste -sd ';')"; fi
  fi
  echo JB
  [ -n "$units" ] && systemctl --user show --timestamp=unix -p Id,ActiveState,Result,ExecMainStartTimestamp,ExecMainExitTimestamp,FragmentPath,Description $units 2>/dev/null
  echo JE
}
main() {
  read -r b1 i1 <<<"$(stat)"
  if [ "$ONCE" = 1 ]; then sleep 1; sample; jobs; return; fi
  n=0
  while :; do
    sleep 0.2
    sample
    [ $((n % 6)) = 0 ] && jobs
    n=$((n + 1))
    read -r -t "$IV" line; rc=$?
    [ $rc = 0 ] || [ $rc -gt 128 ] || return
  done
}
main
