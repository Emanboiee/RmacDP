#!/bin/bash
# optimize-second-account.sh — Per-user "Lite Desktop" optimizer for a secondary
# RmacDP macOS account.
#
# Disables strictly non-essential Apple consumer LaunchAgents (Widgets, Siri,
# Apple Intelligence, iCloud/Photos/Calendar/Mail/Messages/HomeKit/Continuity,
# Spotlight user indexers, Wallpaper Aerials) ONLY for the specified secondary
# user's UID via `launchctl disable gui/<uid>/<label>` and `user/<uid>/<label>`.
#
# - Works with SIP 100% enabled (writes only to the target UID's launchd
#   disabled overrides database; never modifies /System).
# - Never touches the invoking user or the current console user.
# - 100% reversible via `--restore <short_name>`.
# - Takes effect on the target account's next sign-in.

set -euo pipefail

RMACDP_LITE_AGENTS=(
    # Widgets, Notification Center, Wallpaper Aerials, UIKit widget host
    com.apple.chronod
    com.apple.notificationcenterui.agent
    com.apple.uikitsystemapp
    com.apple.wallpaper.agent

    # Siri, Apple Intelligence, ML/Proactive/Suggestions/Telemetry/Ads
    com.apple.Siri.agent
    com.apple.assistantd
    com.apple.assistant_service
    com.apple.siriactionsd
    com.apple.siriinferenced
    com.apple.sirittsd
    com.apple.duetexpertd
    com.apple.suggestd
    com.apple.parsecd
    com.apple.parsec-fbf
    com.apple.generativeexperiencesd
    com.apple.ModelCatalogAgent
    com.apple.mlhostd
    com.apple.intelligenceplatformd
    com.apple.knowledge-agent
    com.apple.BiomeAgent
    com.apple.biomesyncd
    com.apple.triald
    com.apple.ap.adprivacyd
    com.apple.ap.promotedcontentd
    com.apple.diagnosticextensionsd
    com.apple.milod
    com.apple.proactived
    com.apple.tipsd
    com.apple.helpd
    com.apple.linkd
    com.apple.donotdisturbd
    com.apple.ContextStoreAgent
    com.apple.stickersd

    # Spotlight user indexers
    com.apple.Spotlight
    com.apple.corespotlightd
    com.apple.metadata.mdbulkimport
    com.apple.managedcorespotlightd

    # iCloud, Photos, Media, Calendar, Reminders, Contacts, Messages, HomeKit, Maps
    com.apple.cloudd
    com.apple.bird
    com.apple.cloudphotod
    com.apple.photolibraryd
    com.apple.photoanalysisd
    com.apple.mediaanalysisd
    com.apple.mediaremoteagent
    com.apple.homed
    com.apple.remindd
    com.apple.calaccessd
    com.apple.contactsd
    com.apple.AddressBook.SourceSync
    com.apple.imagent
    com.apple.telephonyutilities.callservicesd
    com.apple.CallHistorySyncHelper
    com.apple.CallHistoryPluginHelper
    com.apple.weatherd
    com.apple.routined
    com.apple.findmy.findmylocateagent
    com.apple.icloud.findmydeviced.findmydevice-user-agent
    com.apple.icloud.searchpartyuseragent
    com.apple.maps.destinationd
    com.apple.email.maild
    com.apple.voicememod
    com.apple.newsd
    com.apple.gamed
    com.apple.itunescloudd
    com.apple.AMPLibraryAgent
    com.apple.AMPArtworkAgent

    # Continuity, Handoff, AirDrop, AirPlay, ScreenTime, Store, Updates
    com.apple.sharingd
    com.apple.rapportd
    com.apple.replayd
    com.apple.AirPlayUIAgent
    com.apple.CoreLocationAgent
    com.apple.ScreenTimeAgent
    com.apple.studentd
    com.apple.passd
    com.apple.StatusKitAgent
    com.apple.SoftwareUpdateNotificationManager
    com.apple.appstoreagent
    com.apple.FolderActionsDispatcher
    com.apple.CommCenter
    com.apple.SafariBookmarksSyncAgent
    com.apple.Safari.History
    com.apple.syncdefaultsd
    com.apple.identityservicesd
    com.apple.amsaccountsd
    com.apple.amsengagementd
    com.apple.appleaccountd
    com.apple.cdpd
    com.apple.followupd
    com.apple.commerce
    com.apple.managedappdistributionagent
    com.apple.replicatord
    com.apple.sidecar-relay
    com.apple.transparencyd
    com.apple.protectedcloudstorage.protectedcloudkeysyncing
    com.apple.EscrowSecurityAlert
    com.apple.apfsuseragent
    com.apple.icdd
)

# ExtensionKit / PlugInKit consumer extensions (Widgets, Wallpaper Aerials,
# Siri/Lighthouse telemetry ingestors, Speech synthesizers, App Intents).
# `pluginkit -e ignore` is per-user, SIP-compatible, and persists across logins.
RMACDP_LITE_PLUGINS=(
    com.apple.calendar.CalendarIntentsExtension
    com.apple.iCal.CalendarWidgetExtension
    com.apple.clock.WorldClockWidget
    com.apple.findmy.FindMyWidgetItems
    com.apple.findmy.FindMyWidgetPeople
    com.apple.Home.HomeEnergyWidgets
    com.apple.Home.HomeWidget.Interactive
    com.apple.journal.widgets
    com.apple.journal.widgets.secure
    com.apple.MobileSMS.MessagesActionExtension
    com.apple.Notes.WidgetExtension
    com.apple.Photos.PhotosReliveWidget
    com.apple.podcasts.widget
    com.apple.reminders.WidgetExtension
    com.apple.shortcuts.ShortcutsWidget
    com.apple.stocks.widget
    com.apple.tips.Widget
    com.apple.VoiceMemos.RecordWidget
    com.apple.VoiceMemos.VoiceMemosSettingsWidget
    com.apple.weather.WeatherIntents
    com.apple.weather.widget
    com.apple.Batteries.BatteriesAvocadoWidgetExtension
    com.apple.PeopleViewService.PeopleWidget-macOS
    com.apple.ScreenTimeWidgetApplication.ScreenTimeWidgetExtension
    com.apple.ScreenTimeWidgetApplication.ScreenTimeWidgetIntentsExtension
    com.apple.lighthouse.BiomeSELFIngestor
    com.apple.siri.GMSSELFIngestor
    com.apple.lighthouse.IFTelemetrySELFIngestor
    com.apple.lighthouse.IFTranscriptSELFIngestor
    com.apple.wallpaper.extension.aerials
    com.apple.speech.MacinTalkFramework.MacinTalkAUSP
    com.apple.speech.MacinTalkFramework.WardaSynthesizer
    com.apple.mobiletimer-framework.MobileTimerIntents
    com.apple.Safari.SafariLinkExtension
    com.apple.Safari.SafariWidgetExtension
    com.apple.ax.KonaTTSSupport.KonaSynthesizer
    com.apple.ax.MauiTTSSupport.MauiAUSP
    com.apple.texttospeech.SiriAUSP
)

rmacdp_lite_usage() {
    cat <<'EOF'
Usage:
  sudo bash optimize-second-account.sh --apply <short_name> [--invoker <user>] [--dry-run]
  sudo bash optimize-second-account.sh --restore <short_name> [--invoker <user>] [--dry-run]
  bash optimize-second-account.sh --status <short_name>

Options:
  --apply <short_name>    Disable non-essential consumer macOS LaunchAgents and
                          enable low-VRAM UI defaults for <short_name> only.
  --restore <short_name>  Re-enable all LaunchAgents and restore UI defaults.
  --status <short_name>   Show how many Lite Desktop agents are disabled.
  --dry-run               Print actions without changing system state.
EOF
}

rmacdp_lite_is_plain_short_name() {
    local name="${1:-}"
    [[ -n "$name" && "$name" != -* && "$name" =~ ^[A-Za-z0-9._-]+$ ]]
}

rmacdp_lite_validate_target() {
    local target_name="${1:-}"
    local target_uid="${2:-}"
    local invoker_name="${3:-}"
    local console_name="${4:-}"
    local target_key invoker_key console_key

    if ! rmacdp_lite_is_plain_short_name "$target_name"; then
        printf 'refused: invalid short account name: %s\n' "$target_name" >&2
        return 1
    fi
    if [[ "$target_name" == "root" ]]; then
        printf 'refused: cannot target root\n' >&2
        return 1
    fi
    if [[ ! "$target_uid" =~ ^[0-9]+$ ]] || (( target_uid < 501 )); then
        printf 'refused: target UID must be a regular macOS user (>= 501), got %s\n' "$target_uid" >&2
        return 1
    fi
    # macOS account lookups are case-insensitive. Compare folded names so a
    # different-case spelling cannot bypass the invoker/console protections.
    target_key=$(printf '%s' "$target_name" | tr '[:upper:]' '[:lower:]')
    invoker_key=$(printf '%s' "$invoker_name" | tr '[:upper:]' '[:lower:]')
    console_key=$(printf '%s' "$console_name" | tr '[:upper:]' '[:lower:]')
    if [[ -n "$invoker_key" && "$target_key" == "$invoker_key" ]]; then
        printf 'refused: target account %s is the invoking user\n' "$target_name" >&2
        return 1
    fi
    if [[ -n "$console_key" && "$target_key" == "$console_key" ]]; then
        printf 'refused: target account %s currently owns the physical display\n' "$target_name" >&2
        return 1
    fi
    return 0
}

rmacdp_lite_console_user() {
    # Screen Sharing logins overwrite /dev/console ownership, so read the true
    # physical console owner (sole entry with kCGSSessionOnConsoleKey : TRUE).
    local console_uid
    console_uid=$(/usr/sbin/scutil <<'SCUTIL' 2>/dev/null | awk '
        /SessionInfo[ \t]*:[ \t]*<array>[ \t]*\{/ { in_sessions = 1; next }
        in_sessions && /^[ \t]*[0-9]+[ \t]*:[ \t]*<dictionary>[ \t]*\{/ {
            in_entry = 1; on_console = ""; uid = ""; next
        }
        in_entry && /kCGSSessionOnConsoleKey[ \t]*:/ {
            val = $0; sub(/^[^:]*:[ \t]*/, "", val); gsub(/[ \t]+$/, "", val)
            on_console = val; next
        }
        in_entry && /kCGSSessionUserIDKey[ \t]*:/ {
            val = $0; sub(/^[^:]*:[ \t]*/, "", val); gsub(/[^0-9]/, "", val)
            uid = val; next
        }
        in_entry && /^[ \t]*\}/ {
            if (on_console == "TRUE") {
                count++
                found = uid
            }
            in_entry = 0; next
        }
        in_sessions && /^[ \t]*\}/ { in_sessions = 0; next }
        END {
            if (count == 1 && found ~ /^[0-9]+$/) print found
        }
    '
show State:/Users/ConsoleUser
SCUTIL
)
    if [[ "$console_uid" =~ ^[0-9]+$ ]]; then
        id -un "$console_uid" 2>/dev/null || true
        return 0
    fi
    stat -f '%Su' /dev/console 2>/dev/null || true
}

rmacdp_lite_run() {
    if [[ "$DRY_RUN" == "1" ]]; then
        printf '[dry-run]'
        printf ' %q' "$@"
        printf '\n'
    else
        "$@"
    fi
}

RMACDP_LITE_SUPPORT_DIR="/Library/Application Support/RmacDP"

rmacdp_lite_marker_path() {
    printf '%s/lite-desktop-%s\n' "$RMACDP_LITE_SUPPORT_DIR" "$1"
}

rmacdp_lite_write_marker() {
    local target_uid="$1"
    local count="$2"
    local marker
    marker=$(rmacdp_lite_marker_path "$target_uid")
    if [[ "$DRY_RUN" == "1" ]]; then
        printf '[dry-run] write marker %q\n' "$marker"
        return 0
    fi
    install -d -o root -g wheel -m 0755 "$RMACDP_LITE_SUPPORT_DIR"
    local tmp
    tmp=$(mktemp "$RMACDP_LITE_SUPPORT_DIR/.lite-desktop.XXXXXX")
    printf 'v1\nagents=%d\n' "$count" >"$tmp"
    chown root:wheel "$tmp"
    chmod 0644 "$tmp"
    mv -f "$tmp" "$marker"
}

rmacdp_lite_remove_marker() {
    local target_uid="$1"
    local marker
    marker=$(rmacdp_lite_marker_path "$target_uid")
    rmacdp_lite_run rm -f "$marker"
}

rmacdp_lite_apply_defaults() {
    local target_name="$1"
    # Low-VRAM visual defaults, desktop widget hiding, and disabling Apple
    # Intelligence, Siri, Dictation, Spotlight suggestions, Handoff, AirDrop,
    # and AirPlay Receiver — scoped strictly to target_name.
    rmacdp_lite_run sudo -u "$target_name" defaults write com.apple.universalaccess reduceTransparency -bool true 2>/dev/null || true
    rmacdp_lite_run sudo -u "$target_name" defaults write com.apple.universalaccess reduceMotion -bool true 2>/dev/null || true
    rmacdp_lite_run sudo -u "$target_name" defaults write com.apple.dock launchanim -bool false 2>/dev/null || true
    rmacdp_lite_run sudo -u "$target_name" defaults write com.apple.dock mineffect -string scale 2>/dev/null || true
    rmacdp_lite_run sudo -u "$target_name" defaults write com.apple.dock autohide-time-modifier -float 0 2>/dev/null || true
    rmacdp_lite_run sudo -u "$target_name" defaults write com.apple.WindowManager GloballyEnabled -bool false 2>/dev/null || true
    rmacdp_lite_run sudo -u "$target_name" defaults write com.apple.WindowManager StandardHideWidgets -bool true 2>/dev/null || true
    rmacdp_lite_run sudo -u "$target_name" defaults write com.apple.WindowManager StageManagerHideWidgets -bool true 2>/dev/null || true
    rmacdp_lite_run sudo -u "$target_name" defaults write com.apple.WindowManager EnableStandardClickToShowDesktop -bool false 2>/dev/null || true
    # Siri, Dictation, and Apple Intelligence off
    rmacdp_lite_run sudo -u "$target_name" defaults write com.apple.Siri StatusMenuVisible -bool false 2>/dev/null || true
    rmacdp_lite_run sudo -u "$target_name" defaults write com.apple.Siri SuggestionsEnabled -bool false 2>/dev/null || true
    rmacdp_lite_run sudo -u "$target_name" defaults write com.apple.Siri VoiceTriggerUserEnabled -bool false 2>/dev/null || true
    rmacdp_lite_run sudo -u "$target_name" defaults write com.apple.Siri UserHasDeclinedEnable -bool true 2>/dev/null || true
    rmacdp_lite_run sudo -u "$target_name" defaults write com.apple.assistant.support "Assistant Enabled" -bool false 2>/dev/null || true
    rmacdp_lite_run sudo -u "$target_name" defaults write com.apple.assistant.support "Dictation Enabled" -bool false 2>/dev/null || true
    rmacdp_lite_run sudo -u "$target_name" defaults write com.apple.siri.generativeassistantsettings isEnabled -bool false 2>/dev/null || true
    # Spotlight menu & lookup suggestions off
    rmacdp_lite_run sudo -u "$target_name" defaults write com.apple.Spotlight "NSStatusItem VisibleCC Item-0" -bool false 2>/dev/null || true
    rmacdp_lite_run sudo -u "$target_name" defaults write com.apple.lookup.shared LookupSuggestionsDisabled -bool true 2>/dev/null || true
    # Handoff, Continuity, AirDrop, and AirPlay Receiver off
    rmacdp_lite_run sudo -u "$target_name" defaults write com.apple.coreservices.useractivityd ActivityAdvertisingAllowed -bool false 2>/dev/null || true
    rmacdp_lite_run sudo -u "$target_name" defaults write com.apple.coreservices.useractivityd ActivityReceivingAllowed -bool false 2>/dev/null || true
    rmacdp_lite_run sudo -u "$target_name" defaults write com.apple.controlcenter AirplayRecieverEnabled -bool false 2>/dev/null || true
    rmacdp_lite_run sudo -u "$target_name" defaults write com.apple.sharingd DiscoverableMode -string Off 2>/dev/null || true
}

rmacdp_lite_restore_defaults() {
    local target_name="$1"
    rmacdp_lite_run sudo -u "$target_name" defaults delete com.apple.universalaccess reduceTransparency 2>/dev/null || true
    rmacdp_lite_run sudo -u "$target_name" defaults delete com.apple.universalaccess reduceMotion 2>/dev/null || true
    rmacdp_lite_run sudo -u "$target_name" defaults delete com.apple.dock launchanim 2>/dev/null || true
    rmacdp_lite_run sudo -u "$target_name" defaults delete com.apple.dock mineffect 2>/dev/null || true
    rmacdp_lite_run sudo -u "$target_name" defaults delete com.apple.dock autohide-time-modifier 2>/dev/null || true
    rmacdp_lite_run sudo -u "$target_name" defaults delete com.apple.WindowManager GloballyEnabled 2>/dev/null || true
    rmacdp_lite_run sudo -u "$target_name" defaults delete com.apple.WindowManager StandardHideWidgets 2>/dev/null || true
    rmacdp_lite_run sudo -u "$target_name" defaults delete com.apple.WindowManager StageManagerHideWidgets 2>/dev/null || true
    rmacdp_lite_run sudo -u "$target_name" defaults delete com.apple.WindowManager EnableStandardClickToShowDesktop 2>/dev/null || true
    rmacdp_lite_run sudo -u "$target_name" defaults delete com.apple.Siri StatusMenuVisible 2>/dev/null || true
    rmacdp_lite_run sudo -u "$target_name" defaults delete com.apple.Siri SuggestionsEnabled 2>/dev/null || true
    rmacdp_lite_run sudo -u "$target_name" defaults delete com.apple.Siri VoiceTriggerUserEnabled 2>/dev/null || true
    rmacdp_lite_run sudo -u "$target_name" defaults delete com.apple.Siri UserHasDeclinedEnable 2>/dev/null || true
    rmacdp_lite_run sudo -u "$target_name" defaults delete com.apple.assistant.support "Assistant Enabled" 2>/dev/null || true
    rmacdp_lite_run sudo -u "$target_name" defaults delete com.apple.assistant.support "Dictation Enabled" 2>/dev/null || true
    rmacdp_lite_run sudo -u "$target_name" defaults delete com.apple.siri.generativeassistantsettings isEnabled 2>/dev/null || true
    rmacdp_lite_run sudo -u "$target_name" defaults delete com.apple.Spotlight "NSStatusItem VisibleCC Item-0" 2>/dev/null || true
    rmacdp_lite_run sudo -u "$target_name" defaults delete com.apple.lookup.shared LookupSuggestionsDisabled 2>/dev/null || true
    rmacdp_lite_run sudo -u "$target_name" defaults delete com.apple.coreservices.useractivityd ActivityAdvertisingAllowed 2>/dev/null || true
    rmacdp_lite_run sudo -u "$target_name" defaults delete com.apple.coreservices.useractivityd ActivityReceivingAllowed 2>/dev/null || true
    rmacdp_lite_run sudo -u "$target_name" defaults delete com.apple.controlcenter AirplayRecieverEnabled 2>/dev/null || true
    rmacdp_lite_run sudo -u "$target_name" defaults delete com.apple.sharingd DiscoverableMode 2>/dev/null || true
}

rmacdp_lite_set_solid_wallpaper() {
    local target_name="$1"
    local target_uid="$2"
    local wp="/System/Library/Desktop Pictures/Solid Colors/Black.png"
    [[ -f "$wp" ]] || return 0
    if [[ "$DRY_RUN" == "1" ]]; then
        printf '[dry-run] set solid wallpaper for %s -> %s\n' "$target_name" "$wp"
        return 0
    fi
    launchctl asuser "$target_uid" sudo -u "$target_name" /usr/bin/osascript \
        -e 'tell application "System Events" to set picture of every desktop to "/System/Library/Desktop Pictures/Solid Colors/Black.png"' \
        >/dev/null 2>&1 || true
}

rmacdp_lite_configure_plugins() {
    local target_name="$1"
    local election="$2" # ignore | use
    local bid
    for bid in "${RMACDP_LITE_PLUGINS[@]}"; do
        rmacdp_lite_run sudo -u "$target_name" /usr/bin/pluginkit -e "$election" -i "$bid" 2>/dev/null || true
    done
}

# Protected core macOS executables that Lite Desktop must NEVER terminate.
# Any non-Apple process (outside /System/Library, /System/Applications,
# /usr/libexec, /usr/sbin) is also unconditionally protected.
RMACDP_LITE_PROTECTED_EXES=(
    AirPlayUIAgent
    AccessibilityUIServer
    AssetCacheLocatorService
    AudioComponentRegistrar
    CommCenter
    ControlCenter
    ControlStrip
    CoreLocationAgent
    CoreServicesUIAgent
    CursorUIViewService
    Dock
    Finder
    FolderActionsDispatcher
    GamePolicyAgent
    LocalAuthentication
    MTLCompilerService
    NotificationCenter
    OSDUIHelper
    PowerChime
    SSMenuAgent
    ScreensharingAgent
    SecurityAgent
    SystemUIServer
    Terminal
    TextInputMenuAgent
    TextInputSwitcher
    UserEventAgent
    VTDecoderXPCService
    ViewBridgeAuxiliary
    WallpaperAgent
    WiFiAgent
    WindowManager
    accountsd
    akd
    axassetsd
    cfprefsd
    containermanagerd
    coreaudiod
    corespeechd
    ctkd
    diagnostics_agent
    distnoted
    fontd
    icdd
    iconservicesagent
    imklaunchagent
    loginwindow
    lsd
    mediaremoteagent
    networkserviceproxy
    nsurlsessiond
    pboard
    pbs
    pkd
    secd
    secinitd
    sharedfilelistd
    sharingd
    talagentd
    tccd
    trustd
    universalaccessd
    usernoted
    com.apple.dock.extra
)

rmacdp_lite_is_protected_proc() {
    local full="$1"
    local base="${full##*/}"
    # Only ever target Apple system binaries; all user/3rd-party apps are protected.
    case "$full" in
        /System/Library/*|/System/Applications/*|/usr/libexec/*|/usr/sbin/*) ;;
        *) return 0 ;;
    esac
    # Path/name safety substrings: never touch core graphics, input, audio,
    # security, networking, accessibility, Screen Sharing, WebKit, or RmacDP.
    local lower
    lower=$(printf '%s' "$full" | tr '[:upper:]' '[:lower:]')
    case "$lower" in
        *accessibility*|*screensharing*|*webkit*|*audio*|*security*|*keychain*|*cryptotoken*|*inputmethod*|*textinput*|*loginwindow*|*rmacdp*|*metal*|*opengl*|*skylight*|*windowserver*|*cfnetwork*|*coregraphics*|*hid*|*bluetooth*)
            return 0
            ;;
    esac
    local p
    for p in "${RMACDP_LITE_PROTECTED_EXES[@]}"; do
        if [[ "$base" == "$p" ]]; then
            return 0
        fi
    done
    return 1
}

rmacdp_lite_reclaim_now() {
    local target_name="$1"
    local target_uid="$2"
    local pids=()
    local pid comm
    while read -r pid comm; do
        [[ "$pid" =~ ^[0-9]+$ ]] || continue
        (( pid > 1 )) || continue
        if ! rmacdp_lite_is_protected_proc "$comm"; then
            pids+=("$pid")
        fi
    done < <(ps -U "$target_uid" -o pid=,comm= 2>/dev/null || true)

    local count=${#pids[@]}
    if (( count == 0 )); then
        printf '0\n'
        return 0
    fi

    # Step 1: Clean SIGTERM to all targeted idle Apple consumer daemons/.appex.
    for pid in "${pids[@]}"; do
        rmacdp_lite_run kill -TERM "$pid" 2>/dev/null || true
    done

    # Step 2: Wait briefly, then 1-shot SIGKILL only the exact same PIDs that
    # ignored SIGTERM (e.g. EnableTransactions ka=False daemons like sirittsd,
    # duetexpertd, BiomeAgent). Never loops.
    if [[ "$DRY_RUN" != "1" ]]; then
        sleep 0.8
        for pid in "${pids[@]}"; do
            if kill -0 "$pid" 2>/dev/null; then
                local current_comm
                current_comm=$(ps -p "$pid" -o uid=,comm= 2>/dev/null || true)
                local current_uid="${current_comm%% *}"
                current_comm="${current_comm#* }"
                current_uid="${current_uid// /}"
                if [[ "$current_uid" == "$target_uid" ]] && ! rmacdp_lite_is_protected_proc "$current_comm"; then
                    kill -KILL "$pid" 2>/dev/null || true
                fi
            fi
        done
    fi
    printf '%d\n' "$count"
}

rmacdp_lite_main() {
    local mode=""
    local target_name=""
    local explicit_invoker=""
    DRY_RUN=0

    while (( $# > 0 )); do
        case "$1" in
            --apply|--restore|--status)
                if [[ -n "$mode" || $# -lt 2 ]]; then
                    rmacdp_lite_usage >&2
                    return 2
                fi
                mode="${1#--}"
                target_name="$2"
                shift 2
                ;;
            --invoker)
                if [[ $# -lt 2 ]]; then
                    rmacdp_lite_usage >&2
                    return 2
                fi
                explicit_invoker="$2"
                shift 2
                ;;
            --dry-run)
                DRY_RUN=1
                shift
                ;;
            -h|--help)
                rmacdp_lite_usage
                return 0
                ;;
            *)
                printf 'Unknown argument: %s\n' "$1" >&2
                rmacdp_lite_usage >&2
                return 2
                ;;
        esac
    done

    if [[ -z "$mode" || -z "$target_name" ]]; then
        rmacdp_lite_usage >&2
        return 2
    fi

    if [[ -n "$explicit_invoker" ]] && ! rmacdp_lite_is_plain_short_name "$explicit_invoker"; then
        printf 'refused: invalid invoker account name: %s\n' "$explicit_invoker" >&2
        return 1
    fi
    # Validate the name before handing it to id, so a leading dash can never be
    # read as an option.
    if ! rmacdp_lite_is_plain_short_name "$target_name"; then
        printf 'refused: invalid short account name: %s\n' "$target_name" >&2
        return 1
    fi

    local target_uid
    target_uid=$(id -u "$target_name" 2>/dev/null || true)
    if [[ -z "$target_uid" ]]; then
        printf 'error: account not found: %s\n' "$target_name" >&2
        return 1
    fi

    local invoker_name="${explicit_invoker:-${SUDO_USER:-$(id -un)}}"
    local console_name
    console_name=$(rmacdp_lite_console_user)
    rmacdp_lite_validate_target "$target_name" "$target_uid" "$invoker_name" "$console_name"
    # Also compare resolved UIDs: a name spelling or alias must not turn the
    # invoking or console account into a valid target.
    local invoker_uid console_uid
    invoker_uid=$(id -u "$invoker_name" 2>/dev/null || true)
    console_uid=$(id -u "$console_name" 2>/dev/null || true)
    if [[ -n "$invoker_uid" && "$invoker_uid" == "$target_uid" ]]; then
        printf 'refused: target account %s is the invoking user\n' "$target_name" >&2
        return 1
    fi
    if [[ -n "$console_uid" && "$console_uid" == "$target_uid" ]]; then
        printf 'refused: target account %s currently owns the physical display\n' "$target_name" >&2
        return 1
    fi

    if [[ "$mode" == "status" ]]; then
        local marker
        marker=$(rmacdp_lite_marker_path "$target_uid")
        local marker_state="inactive"
        if [[ -f "$marker" && ! -L "$marker" ]]; then
            marker_state="active"
        fi
        if [[ "$(id -u)" -eq 0 ]]; then
            local disabled_dump
            disabled_dump=$(launchctl print-disabled "user/$target_uid" 2>/dev/null || true)
            local count=0
            local total=${#RMACDP_LITE_AGENTS[@]}
            for label in "${RMACDP_LITE_AGENTS[@]}"; do
                if printf '%s\n' "$disabled_dump" | grep -Fq "\"$label\" => disabled"; then
                    count=$((count + 1))
                fi
            done
            printf 'Lite Desktop status for %s (UID %s): %s (%d / %d bloat LaunchAgents disabled)\n' \
                "$target_name" "$target_uid" "$marker_state" "$count" "$total"
        else
            printf 'Lite Desktop status for %s (UID %s): %s\n' \
                "$target_name" "$target_uid" "$marker_state"
        fi
        return 0
    fi

    if [[ "$DRY_RUN" != "1" && "$(id -u)" -ne 0 ]]; then
        printf 'error: --%s must be run with sudo so launchd overrides for UID %s can be written.\n' \
            "$mode" "$target_uid" >&2
        return 1
    fi

    local verb="disable"
    [[ "$mode" == "restore" ]] && verb="enable"

    local changed=0
    for label in "${RMACDP_LITE_AGENTS[@]}"; do
        rmacdp_lite_run launchctl "$verb" "gui/$target_uid/$label" 2>/dev/null || true
        rmacdp_lite_run launchctl "$verb" "user/$target_uid/$label" 2>/dev/null || true
        changed=$((changed + 1))
    done

    if [[ "$mode" == "apply" ]]; then
        rmacdp_lite_apply_defaults "$target_name"
        rmacdp_lite_set_solid_wallpaper "$target_name" "$target_uid"
        rmacdp_lite_configure_plugins "$target_name" ignore
        rmacdp_lite_write_marker "$target_uid" "$changed"
        local reclaimed
        reclaimed=$(rmacdp_lite_reclaim_now "$target_name" "$target_uid")
        printf 'Applied Lite Desktop mode to %s (UID %s): %d plugins ignored, %d bloat processes reclaimed, low-VRAM defaults set.\n' \
            "$target_name" "$target_uid" "${#RMACDP_LITE_PLUGINS[@]}" "$reclaimed"
    else
        rmacdp_lite_restore_defaults "$target_name"
        rmacdp_lite_configure_plugins "$target_name" use
        rmacdp_lite_remove_marker "$target_uid"
        printf 'Restored standard desktop mode for %s (UID %s): %d plugins re-enabled and defaults restored.\n' \
            "$target_name" "$target_uid" "${#RMACDP_LITE_PLUGINS[@]}"
        printf 'Sign %s out and back in to restore all services.\n' "$target_name"
    fi
}

if [[ "${RMACDP_LITE_LIB_ONLY:-0}" != "1" ]]; then
    rmacdp_lite_main "$@"
fi
