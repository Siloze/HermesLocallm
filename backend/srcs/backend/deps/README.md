# Backend Runtime Assets

This directory contains backend-owned build/runtime assets for the Hermes API image.

## What lives here

- `backend-python-lock.txt`: pinned Python package set for the backend image.
- `vendor/python/`: backend-owned Python wheels used to seed the backend image.
- `vendor/backend-python/site-packages/`: backend-owned site-packages snapshot copied into the image.

## What this is not

- This is not the Hermes backend source tree.
- This is not a runtime mutable cache.
- This is not the MinIO artifact store.

## Ownership rule

The backend image should source its Python runtime vendor from this directory, not from the gateway-manager tree.
The gateway-manager keeps its own isolated runtime vendor snapshot for its own image.
