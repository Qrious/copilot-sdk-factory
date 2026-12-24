#!/usr/bin/env bash
# Waits for one deployment's rollout, and says why when it does not finish.
#
#   bootstrap/rollout.sh <namespace> <deployment> <timeout>
#
# kubectl's own last line is then often "1 old replicas are pending
# termination". That does not mean an old pod is stuck: the new pod is not
# ready, and the old one is kept until it is. So this prints the pods, what
# happened to the newest one and the end of its log.
set -uo pipefail

[ $# -eq 3 ] || { echo "usage: $0 <namespace> <deployment> <timeout>" >&2; exit 2; }
ns="$1"
name="$2"
timeout="$3"

kubectl -n "$ns" rollout status "deploy/$name" --timeout="$timeout" && exit 0

label="app.kubernetes.io/name=$name"
{
  echo
  echo "error: $name did not come up within $timeout."
  kubectl -n "$ns" get pods -l "$label" || true
  pod="$(kubectl -n "$ns" get pods -l "$label" --sort-by=.metadata.creationTimestamp -o name 2>/dev/null | tail -n 1)"
  pod="${pod#pod/}"
  if [ -z "$pod" ]; then
    echo
    echo "There is no pod of $name at all. See: kubectl -n $ns describe deploy/$name"
  else
    echo
    echo "The newest pod, $pod, is the one this deploy started, and it is not ready."
    echo "A pod from before the deploy that is still Running above serves the old code until it is."
    echo
    echo "What happened to $pod:"
    kubectl -n "$ns" get events --field-selector "involvedObject.name=$pod" --sort-by=.lastTimestamp 2>/dev/null | tail -n 8 || true
    # After a restart the attempt that failed is the one before the current one.
    restarts="$(kubectl -n "$ns" get pod "$pod" -o jsonpath='{.status.containerStatuses[0].restartCount}' 2>/dev/null || true)"
    previous=()
    [ "${restarts:-0}" -gt 0 ] 2>/dev/null && previous=(--previous)
    echo
    echo "The end of its log${previous[0]:+ (the attempt before this one)}:"
    log="$(kubectl -n "$ns" logs "$pod" --tail=30 ${previous[@]+"${previous[@]}"} 2>&1 || true)"
    echo "${log:-(nothing: the pod has not started, or it wrote nothing)}"
    echo
    echo "More: kubectl -n $ns describe pod $pod"
  fi
} >&2
exit 1
