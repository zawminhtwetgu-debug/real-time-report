#!/bin/bash
cd "$(dirname "$0")"
node server.js > /tmp/server_console.log 2>&1
echo "EXIT CODE: $?" >> /tmp/server_console.log
