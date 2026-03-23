#!/bin/bash
# Claudio Bridge — Quick Setup
# Run this on your Mac after cloning the repo.
# Prerequisites: Node.js 20+, Claude CLI installed and authenticated

set -euo pipefail

BRIDGE_DIR="$(cd "$(dirname "$0")" && pwd)"
STORE_DIR="$HOME/.claudio-bridge"
DATA_DIR="$STORE_DIR/data"
LOG_DIR="$STORE_DIR/logs"

echo ""
echo "  ╔══════════════════════════════╗"
echo "  ║    Claudio Bridge Setup      ║"
echo "  ╚══════════════════════════════╝"
echo ""

# Check prerequisites
if ! command -v node &> /dev/null; then
    echo "❌ Node.js not found. Install it first: https://nodejs.org"
    exit 1
fi

if ! command -v claude &> /dev/null; then
    echo "❌ Claude CLI not found. Install it first: https://claude.ai/claude-code"
    exit 1
fi

echo "✓ Node.js $(node --version)"
echo "✓ Claude CLI $(claude --version 2>&1 | head -1)"

# Install dependencies
echo ""
echo "Installing dependencies..."
cd "$BRIDGE_DIR"
npm install --production --silent
echo "✓ Dependencies installed"

# Create data directories
mkdir -p "$DATA_DIR" "$LOG_DIR"
echo "✓ Data directory: $STORE_DIR"

# Detect connection method
echo ""
echo "How will your iPhone connect to this Mac?"
echo ""
echo "  1) Tailscale (recommended — direct, fast, works anywhere)"
echo "  2) Local Wi-Fi only (same network required)"
echo ""
read -p "Choose [1/2]: " CONNECT_METHOD

if [ "$CONNECT_METHOD" = "1" ]; then
    # Get Tailscale IP
    TAILSCALE_IP=$(tailscale ip -4 2>/dev/null || echo "")
    if [ -z "$TAILSCALE_IP" ]; then
        echo "❌ Tailscale not running or not installed."
        echo "   Install from: https://tailscale.com/download"
        echo "   Make sure your iPhone also has Tailscale installed and connected."
        exit 1
    fi
    RELAY_URL="ws://$TAILSCALE_IP:8766"
    echo "✓ Tailscale IP: $TAILSCALE_IP"
else
    # Get local IP
    LOCAL_IP=$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || echo "127.0.0.1")
    RELAY_URL="ws://$LOCAL_IP:8766"
    echo "✓ Local IP: $LOCAL_IP"
    echo "  ⚠️  Your iPhone must be on the same Wi-Fi network."
fi

# Create LaunchAgent
PLIST_PATH="$HOME/Library/LaunchAgents/com.claudio.bridge.plist"
WRAPPER_PATH="$STORE_DIR/start-bridge.sh"

cat > "$WRAPPER_PATH" << WRAPPER
#!/bin/bash
set -euo pipefail
export HOME="$HOME"
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:\$HOME/.npm-global/bin"
cd "$BRIDGE_DIR"
exec /usr/bin/caffeinate -ism /usr/bin/env node bin/claudio.js up
WRAPPER
chmod +x "$WRAPPER_PATH"

cat > "$PLIST_PATH" << PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.claudio.bridge</string>
    <key>ProgramArguments</key>
    <array>
        <string>/bin/bash</string>
        <string>$WRAPPER_PATH</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>ThrottleInterval</key>
    <integer>15</integer>
    <key>WorkingDirectory</key>
    <string>$HOME</string>
    <key>StandardOutPath</key>
    <string>$LOG_DIR/bridge.log</string>
    <key>StandardErrorPath</key>
    <string>$LOG_DIR/bridge.log</string>
    <key>EnvironmentVariables</key>
    <dict>
        <key>CLAUDIO_RELAY</key>
        <string>$RELAY_URL</string>
        <key>BRIDGE_PAIRING_FILE</key>
        <string>/tmp/claudio-pairing.json</string>
        <key>BRIDGE_STORE_DIR</key>
        <string>$STORE_DIR</string>
        <key>BRIDGE_KEYCHAIN_SERVICE</key>
        <string>com.claudio.bridge</string>
        <key>BRIDGE_THREADS_PATH</key>
        <string>$DATA_DIR/threads.json</string>
        <key>BRIDGE_STATE_DIR</key>
        <string>$STORE_DIR</string>
        <key>BRIDGE_WS_PORT</key>
        <string>8766</string>
        <key>HOME</key>
        <string>$HOME</string>
        <key>PATH</key>
        <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
    </dict>
</dict>
</plist>
PLIST

echo "✓ LaunchAgent created"

# Start the bridge
launchctl load "$PLIST_PATH" 2>/dev/null || true
sleep 3

# Check if running
if launchctl list com.claudio.bridge 2>/dev/null | grep -q "PID"; then
    echo "✓ Bridge is running"
else
    echo "⚠️  Bridge may still be starting. Check: launchctl list com.claudio.bridge"
fi

# Generate QR
echo ""
if [ -f /tmp/claudio-pairing.json ]; then
    if command -v python3 &> /dev/null; then
        python3 -c "
import qrcode
img = qrcode.make(open('/tmp/claudio-pairing.json').read(), box_size=12, border=4)
img.save('/tmp/claudio-qr.png')
" 2>/dev/null && {
            open /tmp/claudio-qr.png
            echo "✓ QR code opened — scan it from the Claudio app on your iPhone"
        } || {
            echo "QR code generation requires: pip3 install qrcode[pil]"
            echo "Pairing payload saved to: /tmp/claudio-pairing.json"
        }
    else
        echo "Pairing payload saved to: /tmp/claudio-pairing.json"
    fi
else
    echo "⚠️  Pairing file not ready yet. Wait a moment and run:"
    echo "    python3 -c \"import qrcode; img = qrcode.make(open('/tmp/claudio-pairing.json').read(), box_size=12, border=4); img.save('/tmp/claudio-qr.png')\" && open /tmp/claudio-qr.png"
fi

echo ""
echo "═══════════════════════════════════════════"
echo "  Setup complete!"
echo ""
echo "  Bridge log:  $LOG_DIR/bridge.log"
echo "  Bridge data: $STORE_DIR"
echo "  Relay URL:   $RELAY_URL"
echo ""
echo "  To stop:     launchctl stop com.claudio.bridge"
echo "  To restart:  launchctl stop com.claudio.bridge && launchctl start com.claudio.bridge"
echo "  To uninstall: launchctl unload $PLIST_PATH && rm $PLIST_PATH"
echo "═══════════════════════════════════════════"
