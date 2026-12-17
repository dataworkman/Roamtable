#!/bin/bash
# Daily batch: work through data/big-queue.txt until the API limit stops it.
# Runs at 03:00 on production. refresh.mjs skips a slug that already has
# stored ranks (no Google call); this loop then moves on to the next region.
cd ~/roamtable
Q=data/big-queue.txt
LOG=data/backups/big-queue-$(date +%Y%m%d).log
[ -s "$Q" ] || { echo "queue empty" >> "$LOG"; exit 0; }
cp data/roamtable.sqlite data/backups/roamtable-$(date +%Y%m%d-%H%M%S)-pre-queue.sqlite
while read -r mode slug; do
  [ -z "$slug" ] && continue
  flag=""; [ "$mode" = recluster ] && flag="--recluster"
  out=$(node --env-file=.env scripts/refresh.mjs $flag "$slug" 2>&1); echo "== $mode $slug" >> "$LOG"; echo "$out" >> "$LOG"
  if echo "$out" | grep -qi "limit reached"; then echo "stopped at $mode $slug" >> "$LOG"; break; fi
  sed -i "0,/^$mode $slug\$/{/^$mode $slug\$/d}" "$Q"
done < <(cat "$Q")
echo "remaining: $(wc -l < "$Q")" >> "$LOG"
