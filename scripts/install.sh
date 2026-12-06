#!/usr/bin/env sh
set -eu

DEFAULT_REPO="__PALKA_GH_REPO__"
REPO="${PALKA_GH_REPO:-}"
TAG="${PALKA_GH_TAG:-latest}"

if [ -z "$REPO" ]; then
  case "$DEFAULT_REPO" in
    */*)
      REPO="$DEFAULT_REPO"
      ;;
  esac
fi

if [ -z "$REPO" ]; then
  printf '%s\n' "Error: repository slug is not configured. Use the release install.sh URL, or set PALKA_GH_REPO=owner/repo." >&2
  exit 1
fi

if ! command -v curl >/dev/null 2>&1; then
  printf '%s\n' "Error: curl is required." >&2
  exit 1
fi

if ! command -v powershell.exe >/dev/null 2>&1; then
  printf '%s\n' "Error: Palka Windows installer requires Windows (Git Bash / MSYS2 / WSL with powershell.exe)." >&2
  exit 1
fi

BASE_URL="https://github.com/${REPO}/releases/latest/download"
if [ "$TAG" != "latest" ]; then
  BASE_URL="https://github.com/${REPO}/releases/download/${TAG}"
fi

TMP_BASE=""
if command -v cygpath >/dev/null 2>&1; then
  RAW_WIN_TEMP="${TEMP:-${TMP:-}}"
  if [ -n "$RAW_WIN_TEMP" ]; then
    TMP_BASE="$(cygpath -u "$RAW_WIN_TEMP" 2>/dev/null || true)"
  fi
elif command -v wslpath >/dev/null 2>&1 && command -v cmd.exe >/dev/null 2>&1; then
  RAW_WIN_TEMP="$(cmd.exe /c echo %TEMP% 2>/dev/null | tr -d '\r' || true)"
  if [ -n "$RAW_WIN_TEMP" ] && [ "$RAW_WIN_TEMP" != "%TEMP%" ]; then
    TMP_BASE="$(wslpath -u "$RAW_WIN_TEMP" 2>/dev/null || true)"
  fi
fi

if [ -n "$TMP_BASE" ] && [ -d "$TMP_BASE" ]; then
  TMP_DIR="$(mktemp -d "${TMP_BASE%/}/palka-install.XXXXXX")"
else
  TMP_DIR="$(mktemp -d)"
fi

cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT INT TERM

PS1_POSIX="${TMP_DIR}/get.ps1"
printf '%s\n' "Downloading Windows installer for ${REPO} (${TAG})..."
curl -fsSL "${BASE_URL}/get.ps1" -o "$PS1_POSIX"

if command -v cygpath >/dev/null 2>&1; then
  PS1_WIN="$(cygpath -w "$PS1_POSIX")"
elif command -v wslpath >/dev/null 2>&1; then
  PS1_WIN="$(wslpath -w "$PS1_POSIX")"
else
  PS1_WIN="$PS1_POSIX"
fi

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$PS1_WIN" -Repo "$REPO" -Tag "$TAG"
