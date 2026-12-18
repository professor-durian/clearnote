#!/bin/sh
# Install (or repair) ClearNote on a Mac:
#   curl -fsSL https://raw.githubusercontent.com/professor-durian/clearnote/main/tools/install-mac.sh | sh
#
# Puts ClearNote in ~/code/clearnote, starts its server at login, and opens the
# extension folder so you can load it in Chrome. Safe to run again.
set -eu

REPO="${CLEARNOTE_REPO:-https://github.com/professor-durian/clearnote.git}"
DIR="${CLEARNOTE_DIR:-$HOME/code/clearnote}"
ENV_FILE="$HOME/.clearnote.env"

say() { printf '\n\033[1m%s\033[0m\n' "$1"; }
fail() { printf '\n%s\n' "$1" >&2; exit 1; }

command -v git >/dev/null 2>&1 || fail "git is missing. Run: xcode-select --install   then run this again."

# Node: Homebrew's, nvm's or anything on PATH, version 22 or newer.
NODE="$(command -v node 2>/dev/null || true)"
if [ -z "$NODE" ] && [ -s "$HOME/.nvm/nvm.sh" ]; then
  . "$HOME/.nvm/nvm.sh"
  NODE="$(command -v node 2>/dev/null || true)"
fi
if [ -z "$NODE" ]; then
  if command -v brew >/dev/null 2>&1; then
    say "Installing Node.js with Homebrew"
    brew install node
    NODE="$(command -v node)"
  else
    fail "Node.js is missing. Install it from https://nodejs.org (LTS), then run this again."
  fi
fi
MAJOR="$("$NODE" -p 'process.versions.node.split(".")[0]')"
[ "$MAJOR" -ge 22 ] || fail "Node.js $MAJOR is too old; ClearNote needs 22 or newer."

if [ -d "$DIR/.git" ]; then
  say "Updating $DIR"
  # npm may have rewritten the package lock on an earlier run; that isn't yours.
  git -C "$DIR" checkout -- server/package-lock.json 2>/dev/null || true
  git -C "$DIR" fetch --quiet origin
  BRANCH="$(git -C "$DIR" rev-parse --abbrev-ref HEAD)"
  if ! git -C "$DIR" merge --ff-only --quiet "origin/$BRANCH" 2>/dev/null; then
    # The history on GitHub was rewritten (same changes, new commit ids).
    # Follow it, but only when this copy has no commits or edits of its own.
    if [ -z "$(git -C "$DIR" cherry "origin/$BRANCH" HEAD | grep '^+')" ] && [ -z "$(git -C "$DIR" status --porcelain --untracked-files=no)" ]; then
      git -C "$DIR" reset --hard --quiet "origin/$BRANCH"
    else
      fail "$DIR has changes of its own, so it can't be updated automatically."
    fi
  fi
else
  say "Downloading ClearNote to $DIR"
  mkdir -p "$(dirname "$DIR")"
  git clone "$REPO" "$DIR"
fi

say "Installing the server's packages"
cd "$DIR/server"
# ci installs exactly what the lock file lists and leaves it unchanged, so
# later one-click updates don't see a local change.
PATH="$(dirname "$NODE"):$PATH" npm ci --omit=dev --no-audit --no-fund

# launchd starts with no PATH: remember which Node to use.
touch "$ENV_FILE"
chmod 600 "$ENV_FILE"
if grep -q '^CLEARNOTE_NODE=' "$ENV_FILE"; then
  sed -i '' "s|^CLEARNOTE_NODE=.*|CLEARNOTE_NODE=$NODE|" "$ENV_FILE"
else
  echo "CLEARNOTE_NODE=$NODE" >> "$ENV_FILE"
fi

# ffmpeg turns recordings into MP3s for Drive or a folder.
if ! command -v ffmpeg >/dev/null 2>&1 && [ ! -x /opt/homebrew/bin/ffmpeg ] && [ ! -x /usr/local/bin/ffmpeg ]; then
  if command -v brew >/dev/null 2>&1; then
    say "Installing ffmpeg (for saving audio)"
    brew install ffmpeg || echo "ffmpeg didn't install; audio files won't be saved until it is."
  else
    echo "ffmpeg is missing: audio files won't be saved. Install Homebrew from brew.sh, then run this again."
  fi
fi

say "Starting the server at login"
sh "$DIR/server/install-agent.sh"

for i in 1 2 3 4 5 6 7 8 9 10; do
  curl -fsS --max-time 2 http://localhost:8787/api/health >/dev/null 2>&1 && break
  sleep 1
done

say "Last step, in Chrome"
cat <<EOF
  1. Open chrome://extensions and turn on Developer mode (top right).
  2. Click "Load unpacked" and choose: $DIR/extension
     (a Finder window with that folder is opening now)
  3. Open http://localhost:8787 › Settings:
     - Connections: paste the same Google client ID and secret as your other
       computer, then Connect Google with the same account. Your meetings from
       other computers appear within a few minutes.
     - AI: paste your Anthropic or OpenRouter key.
  Later updates: a banner in the dashboard offers them; one click installs.
EOF
open "$DIR/extension" 2>/dev/null || true
open "http://localhost:8787/#/settings/connections" 2>/dev/null || true
