#!/bin/sh
# End-to-end demo against the bundled pricing-service. Uses a throwaway TWINLAB_HOME.
set -e
cd "$(dirname "$0")/.."
export TWINLAB_HOME="${TWINLAB_HOME:-$(mktemp -d)/twinlab}"
T="node bin/twinlab.js"
$T init examples/pricing-service --name pricing-demo --force
$T learn
$T try --set config.json:discountThreshold=50
$T sweep examples/pricing-service/factors.json
$T bisect examples/pricing-service-refactor.diff
$T report
