#!/bin/bash
# demo.sh — sends synthetic demo traffic to a local tokenbrook-server
# usage: scripts/demo.sh [count] [delay]   (server must be running on localhost:8080)
#   count: number of demo offices to run (default 1)
#   delay: seconds between starting each office (default 5)
function post() {
    curl -o /dev/null -s -w "%{http_code}\n" -X POST localhost:8080/ingest -H 'Content-Type: application/json' -d "$1" > /dev/null;
}
function office() {
    post '{"v":1,"type":"office_close","office_id":"'$1'"}'
    post '{"v":1,"type":"office_open","office_id":"'$1'"}'
    post '{"v":1,"type":"lead_busy","office_id":"'$1'"}'
    post '{"v":1,"type":"char_enter","office_id":"'$1'","char_id":"a1","look":"1"}'
    sleep 1
    post '{"v":1,"type":"char_enter","office_id":"'$1'","char_id":"a2","look":"1"}'
    sleep 1
    post '{"v":1,"type":"char_enter","office_id":"'$1'","char_id":"a3","look":"2"}'
    sleep 1
    post '{"v":1,"type":"char_enter","office_id":"'$1'","char_id":"a4","look":"2"}'
    sleep 1
    post '{"v":1,"type":"char_enter","office_id":"'$1'","char_id":"a5","look":"3"}'
    sleep 1
    post '{"v":1,"type":"char_enter","office_id":"'$1'","char_id":"a6","look":"3"}'
    sleep 1
    post '{"v":1,"type":"char_enter","office_id":"'$1'","char_id":"a7","look":"4"}'
    sleep 1
    post '{"v":1,"type":"char_enter","office_id":"'$1'","char_id":"a8","look":"4"}'
    sleep 1
    post '{"v":1,"type":"char_enter","office_id":"'$1'","char_id":"a9","look":"5"}'
    sleep 1
    post '{"v":1,"type":"char_enter","office_id":"'$1'","char_id":"a10","look":"5"}'
    sleep 1
    post '{"v":1,"type":"char_enter","office_id":"'$1'","char_id":"a11","look":"6"}'
    sleep 1
    post '{"v":1,"type":"char_enter","office_id":"'$1'","char_id":"a12","look":"6"}'
    sleep 1
    post '{"v":1,"type":"char_enter","office_id":"'$1'","char_id":"a13","look":"7"}'
    sleep 1
    post '{"v":1,"type":"char_enter","office_id":"'$1'","char_id":"a14","look":"7"}'
    sleep 1
    post '{"v":1,"type":"char_enter","office_id":"'$1'","char_id":"a15","look":"8"}'
    sleep 1
    post '{"v":1,"type":"char_enter","office_id":"'$1'","char_id":"a16","look":"8"}'
    sleep 1
    post '{"v":1,"type":"char_enter","office_id":"'$1'","char_id":"a17","look":"9"}'
    sleep 1
    post '{"v":1,"type":"char_enter","office_id":"'$1'","char_id":"a18","look":"9"}'
    sleep 1
    post '{"v":1,"type":"char_enter","office_id":"'$1'","char_id":"a19","look":"10"}'
    sleep 1
    post '{"v":1,"type":"char_enter","office_id":"'$1'","char_id":"a20","look":"10"}'
    sleep 30
    post '{"v":1,"type":"char_leave","office_id":"'$1'","char_id":"a1"}'
    sleep 1
    post '{"v":1,"type":"char_leave","office_id":"'$1'","char_id":"a2"}'
    sleep 1
    post '{"v":1,"type":"char_leave","office_id":"'$1'","char_id":"a3"}'
    sleep 1
    post '{"v":1,"type":"char_leave","office_id":"'$1'","char_id":"a4"}'
    sleep 1
    post '{"v":1,"type":"char_leave","office_id":"'$1'","char_id":"a5"}'
    sleep 1
    post '{"v":1,"type":"char_leave","office_id":"'$1'","char_id":"a6"}'
    sleep 1
    post '{"v":1,"type":"char_leave","office_id":"'$1'","char_id":"a7"}'
    sleep 1
    post '{"v":1,"type":"char_leave","office_id":"'$1'","char_id":"a8"}'
    sleep 1
    post '{"v":1,"type":"char_leave","office_id":"'$1'","char_id":"a9"}'
    sleep 1
    post '{"v":1,"type":"char_leave","office_id":"'$1'","char_id":"a10"}'
    sleep 1
    post '{"v":1,"type":"char_leave","office_id":"'$1'","char_id":"a11"}'
    sleep 1
    post '{"v":1,"type":"char_leave","office_id":"'$1'","char_id":"a12"}'
    sleep 1
    post '{"v":1,"type":"char_leave","office_id":"'$1'","char_id":"a13"}'
    sleep 1
    post '{"v":1,"type":"char_leave","office_id":"'$1'","char_id":"a14"}'
    sleep 1
    post '{"v":1,"type":"char_leave","office_id":"'$1'","char_id":"a15"}'
    sleep 1
    post '{"v":1,"type":"char_leave","office_id":"'$1'","char_id":"a16"}'
    sleep 1
    post '{"v":1,"type":"char_leave","office_id":"'$1'","char_id":"a17"}'
    sleep 1
    post '{"v":1,"type":"char_leave","office_id":"'$1'","char_id":"a18"}'
    sleep 1
    post '{"v":1,"type":"char_leave","office_id":"'$1'","char_id":"a19"}'
    sleep 1
    post '{"v":1,"type":"char_leave","office_id":"'$1'","char_id":"a20"}'
    sleep 5
    post '{"v":1,"type":"lead_idle","office_id":"'$1'"}'
    sleep 10
    post '{"v":1,"type":"office_close","office_id":"'$1'"}'
}
count="${1:-1}"
delay="${2:-5}"

for ((i = 1; i <= count; i++)); do
    # echo "Closing office: demo$i"
    post '{"v":1,"type":"office_close","office_id":"'$1'"}'
done

for ((i = 1; i <= count; i++)); do
    # echo "Running office: demo$i"
    office "demo$i" &
    if ((i < count)); then
        sleep "$delay"
    fi
done
wait
