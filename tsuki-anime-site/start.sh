#!/bin/sh
# Change the password below before you start the site.
export ADMIN_PASSWORD="change-this-password"
# Largest single file you can upload, in GB.
export MAX_UPLOAD_GB=20
cd "$(dirname "$0")"
node server.js
