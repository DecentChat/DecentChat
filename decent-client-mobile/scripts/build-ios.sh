#!/bin/bash
set -e
echo "Building web assets..."
bunx vite build
echo "Syncing to iOS..."
bunx cap sync ios
echo "Done! Open in Xcode:"
echo "  bunx cap open ios"
