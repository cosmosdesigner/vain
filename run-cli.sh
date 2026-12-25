#!/usr/bin/env bash
exec script -q /dev/null bash -c "ELECTRON_RUN_AS_NODE=1 node '$1'"
