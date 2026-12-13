#!/bin/sh
# Install the narrow root helper used by RmacDP Experimental's normal logout.
#
# Run as the account that uses RmacDP:
#   sudo bash install-logout-helper.sh
#
# To also install the in-session logout agent for the account RmacDP logs out:
#   sudo bash install-logout-helper.sh --agent SHORT_NAME \
#       "/Applications/RmacDP Experimental.app"
#
# This does not touch the older /etc/sudoers.d/rmacdp rule used by stable
# RmacDP. Stable still bootstraps the GUI domain out; Experimental does not.

set -eu
PATH=/usr/bin:/bin:/usr/sbin:/sbin
export PATH

helper_path=/usr/local/libexec/rmacdp-logout
sudoers_path=/etc/sudoers.d/rmacdp-logout
repo_dir=$(cd "$(dirname "$0")" && pwd)
helper_source=$repo_dir/Sources/rmacdp-logout

request_dir='/Library/Application Support/RmacDP'
ack_dir="$request_dir/acks"

# BEGIN logout-installer-core
# rmacdp_is_plain_short_name NAME
#
# Same plain macOS short-name alphabet the helper accepts for its target. It
# keeps an account name from injecting a second sudoers line.
rmacdp_is_plain_short_name() {
    case "$1" in
        ''|[-]*|*[!A-Za-z0-9._-]*) return 1 ;;
    esac
    return 0
}

# rmacdp_is_plain_file_name NAME
#
# A bundle executable name may contain spaces, but never a path separator, a
# leading dash, or a newline.
rmacdp_is_plain_file_name() {
    case "$1" in
        ''|.|..|[-]*|*/*|*'
'*) return 1 ;;
    esac
    return 0
}

# rmacdp_sudoers_rule ACCOUNT HELPER_PATH
rmacdp_sudoers_rule() {
    printf '%s ALL = (root) NOPASSWD: %s\n' "$1" "$2"
}

# rmacdp_install_mode ARGS...
#
# Pure argument parser. Prints helper, agent, or usage.
rmacdp_install_mode() {
    case "$#" in
        0) printf '%s\n' 'helper' ;;
        3)
            if [ "$1" = '--agent' ]; then
                printf '%s\n' 'agent'
            else
                printf '%s\n' 'usage'
            fi
            ;;
        *) printf '%s\n' 'usage' ;;
    esac
}

# rmacdp_agent_target_allowed TARGET INVOKER
#
# The agent is for a real, non-root account other than the one running the
# installer. The helper separately refuses to log out the invoker.
rmacdp_agent_target_allowed() {
    target=$1
    invoker=$2
    [ -n "$target" ] || return 1
    [ "$target" != 'root' ] || return 1
    [ "$target" != "$invoker" ] || return 1
    return 0
}

rmacdp_launch_agent_label=local.rmacdp.logout-agent
rmacdp_launch_agent_name=$rmacdp_launch_agent_label.plist
rmacdp_agent_dir=/usr/local/libexec/rmacdp-logout-agent
rmacdp_agent_bundle="$rmacdp_agent_dir/RmacDP Experimental.app"
rmacdp_agent_path="$rmacdp_agent_bundle/Contents/MacOS/RmacDP Experimental"

# rmacdp_launch_agent_path HOME
rmacdp_launch_agent_path() {
    printf '%s/Library/LaunchAgents/%s\n' "$1" "$rmacdp_launch_agent_name"
}

# rmacdp_launch_agent_plist AGENT_PATH
#
# Per-user LaunchAgent: Aqua sessions only, starts at sign-in, and does not
# keep restarting. The installer writes it but never bootstraps it into a
# running GUI.
rmacdp_launch_agent_plist() {
    agent_path=$1
    cat <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>$rmacdp_launch_agent_label</string>
    <key>ProgramArguments</key>
    <array>
        <string>$agent_path</string>
        <string>--logout-agent</string>
    </array>
    <key>LimitLoadToSessionType</key>
    <string>Aqua</string>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <false/>
    <key>ProcessType</key>
    <string>Interactive</string>
</dict>
</plist>
PLIST
}
# END logout-installer-core

usage() {
    printf '%s\n' 'usage: sudo bash install-logout-helper.sh [--agent SHORT_NAME APP_PATH]' >&2
    exit 64
}

die() {
    printf '%s\n' "$1" >&2
    exit 1
}

mode=$(rmacdp_install_mode "$@")
[ "$mode" != usage ] || usage

[ "$(id -u)" -eq 0 ] || die 'Run this with sudo: sudo bash install-logout-helper.sh'
sudo_user=${SUDO_USER:-}
[ -n "$sudo_user" ] || die 'SUDO_USER is empty; run this through sudo as the RmacDP account.'
rmacdp_is_plain_short_name "$sudo_user" || die "SUDO_USER is not a plain account name: $sudo_user"
sudo_uid=${SUDO_UID:-}
resolved_sudo_uid=$(id -u "$sudo_user" 2>/dev/null) || die "SUDO_USER does not name a local account: $sudo_user"
if [ -n "$sudo_uid" ] && [ "$resolved_sudo_uid" != "$sudo_uid" ]; then
    die "SUDO_USER ($sudo_user) does not match SUDO_UID ($sudo_uid); refusing."
fi

target_name=
target_home=
app_path=
app_executable=
if [ "$mode" = 'agent' ]; then
    target_name=$2
    app_path=$3
    rmacdp_is_plain_short_name "$target_name" || die "Target is not a plain account name: $target_name"
    rmacdp_agent_target_allowed "$target_name" "$sudo_user" || die "Refusing to install the logout agent for $target_name; choose a non-root account other than $sudo_user."
    case "$app_path" in
        /*) ;;
        *) die 'The Experimental app path must be absolute.' ;;
    esac
    case "$app_path" in
        *'
'*) die 'The Experimental app path must be one line.' ;;
    esac
fi

[ -f "$helper_source" ] && [ ! -L "$helper_source" ] || die "Missing or unsafe helper source: $helper_source"
sh -n "$helper_source" || die "The helper source has a shell syntax error: $helper_source"
command -v visudo >/dev/null 2>&1 || die 'visudo is missing; refusing to install an unvalidated sudoers rule.'
[ -d /etc/sudoers.d ] || die '/etc/sudoers.d is missing; refusing to write a rule that cannot be read.'
grep -Eq '^[#@]includedir[[:space:]]+.*sudoers\.d([[:space:]]|$)' /etc/sudoers || die '/etc/sudoers does not include /etc/sudoers.d; the rule would not apply.'
[ ! -L "$sudoers_path" ] || die "$sudoers_path is a symlink; remove it and run the installer again."
[ ! -L "$helper_path" ] || die "$helper_path is a symlink; remove it and run the installer again."

temporary_rule=
temporary_agent=
temporary_plist=
cleanup() {
    [ -z "$temporary_rule" ] || rm -f "$temporary_rule"
    [ -z "$temporary_agent" ] || rm -rf "$temporary_agent"
    [ -z "$temporary_plist" ] || rm -f "$temporary_plist"
}
trap cleanup EXIT

export LC_ALL=C
existing_warnings=
if ! baseline=$(visudo -c 2>&1); then
    existing_warnings=$(printf '%s\n' "$baseline" | sed '/: parsed OK$/d')
    [ -n "$existing_warnings" ] || die "$baseline"
    if printf '%s\n' "$existing_warnings" | grep -Ev '^(/private)?/etc/sudoers.d/[A-Za-z0-9_-]+: bad permissions, should be mode 0440$' >/dev/null; then
        die "$baseline"
    fi
    printf 'Existing permissions warning: %s\n' "$existing_warnings" >&2
fi
install -d -o root -g wheel -m 0755 /usr/local/libexec
install -o root -g wheel -m 0755 "$helper_source" "$helper_path"

temporary_rule=$(mktemp "${TMPDIR:-/tmp}/rmacdp-logout-sudoers.XXXXXX")
{
    printf '%s\n' '# RmacDP Experimental: request a normal logout through the narrow helper.'
    printf '%s\n' '# The helper, not this rule, validates the target account and session.'
    rmacdp_sudoers_rule "$sudo_user" "$helper_path"
} >"$temporary_rule"

visudo -cf "$temporary_rule" >/dev/null || die 'The generated sudoers rule failed validation; nothing was installed.'
install -o root -g wheel -m 0440 "$temporary_rule" "$sudoers_path"

if ! full_sudoers_check=$(visudo -c 2>&1) && {
    [ -z "$existing_warnings" ] ||
    [ "$(printf '%s\n' "$full_sudoers_check" | sed '/: parsed OK$/d')" != "$existing_warnings" ] ||
    ! printf '%s\n' "$full_sudoers_check" | grep -Fq "$sudoers_path: parsed OK"
}; then
    rm -f "$sudoers_path"
    printf '%s\n' "The full sudoers configuration did not validate, so $sudoers_path was removed:" >&2
    printf '%s\n' "$full_sudoers_check" >&2
    exit 1
fi

printf '%s\n' "Installed $helper_path"
printf '%s\n' "Installed $sudoers_path for $sudo_user"
if [ -f /etc/sudoers.d/rmacdp ]; then
    printf '%s\n' 'Note: /etc/sudoers.d/rmacdp is the older stable rule. It was left untouched.'
fi

if [ "$mode" = 'agent' ]; then
    target_uid=$(id -u "$target_name" 2>/dev/null) || die "Unknown account: $target_name"
    [ "$target_uid" -ne 0 ] || die 'Refusing to install a logout agent for root.'
    target_home=$(/usr/bin/dscl . -read "/Users/$target_name" NFSHomeDirectory 2>/dev/null | awk 'NR == 1 { print $2 }')
    [ -n "$target_home" ] || die "Cannot read the home directory for $target_name."
    case "$target_home" in
        /?*) ;;
        *) die "Home directory for $target_name is not absolute: $target_home" ;;
    esac
    [ "$target_home" != '/' ] || die "Refusing to use / as the home directory for $target_name."
    [ -d "$target_home" ] && [ ! -L "$target_home" ] || die "Home directory for $target_name is missing or unsafe: $target_home"
    home_owner=$(stat -f '%u' "$target_home" 2>/dev/null) || die "Cannot read the owner of $target_home."
    [ "$home_owner" = "$target_uid" ] || die "$target_home is not owned by $target_name."

    [ -d "$app_path" ] && [ ! -L "$app_path" ] || die "Not a safe app bundle: $app_path"
    app_info=$app_path/Contents/Info.plist
    [ -f "$app_info" ] && [ ! -L "$app_info" ] || die "Missing Info.plist: $app_info"
    bundle_id=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$app_info" 2>/dev/null) || die "Cannot read CFBundleIdentifier from $app_info."
    [ "$bundle_id" = 'local.rmacdp.experimental' ] || die "Not RmacDP Experimental: $app_path has bundle id $bundle_id."
    executable_name=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$app_info" 2>/dev/null) || die "Cannot read CFBundleExecutable from $app_info."
    rmacdp_is_plain_file_name "$executable_name" || die "Unsafe CFBundleExecutable: $executable_name"
    app_executable=$app_path/Contents/MacOS/$executable_name
    [ -f "$app_executable" ] && [ ! -L "$app_executable" ] && [ -x "$app_executable" ] || die "Missing executable: $app_executable"
    /usr/bin/codesign --verify --deep --strict "$app_path" >/dev/null 2>&1 || die "The Experimental app signature did not verify: $app_path"

    if [ -e "$request_dir" ] || [ -L "$request_dir" ]; then
        [ -d "$request_dir" ] && [ ! -L "$request_dir" ] || die "$request_dir is not a safe directory."
        request_owner=$(stat -f '%u' "$request_dir" 2>/dev/null) || die "Cannot read the owner of $request_dir."
        [ "$request_owner" = 0 ] || die "$request_dir must be owned by root (found uid $request_owner)."
    else
        install -d -o root -g wheel -m 0755 "$request_dir"
    fi
    if [ -e "$ack_dir" ] || [ -L "$ack_dir" ]; then
        [ -d "$ack_dir" ] && [ ! -L "$ack_dir" ] || die "$ack_dir is not a safe directory."
        ack_owner=$(stat -f '%u' "$ack_dir" 2>/dev/null) || die "Cannot read the owner of $ack_dir."
        [ "$ack_owner" = 0 ] || die "$ack_dir must be owned by root (found uid $ack_owner)."
    else
        install -d -o root -g wheel -m 1777 "$ack_dir"
    fi
    chmod 0755 "$request_dir"
    chmod 1777 "$ack_dir"

    if [ -e "$rmacdp_agent_dir" ] || [ -L "$rmacdp_agent_dir" ]; then
        [ -d "$rmacdp_agent_dir" ] && [ ! -L "$rmacdp_agent_dir" ] || die "$rmacdp_agent_dir is not a safe directory."
        agent_dir_owner=$(stat -f '%u' "$rmacdp_agent_dir" 2>/dev/null) || die "Cannot read the owner of $rmacdp_agent_dir."
        [ "$agent_dir_owner" = 0 ] || die "$rmacdp_agent_dir must be owned by root (found uid $agent_dir_owner)."
    else
        install -d -o root -g wheel -m 0755 "$rmacdp_agent_dir"
    fi
    [ ! -L "$rmacdp_agent_path" ] || die "$rmacdp_agent_path is a symlink; remove it and run the installer again."
    if [ -e "$rmacdp_agent_path" ]; then
        [ -f "$rmacdp_agent_path" ] || die "$rmacdp_agent_path is not a regular file."
        agent_owner=$(stat -f '%u' "$rmacdp_agent_path" 2>/dev/null) || die "Cannot read the owner of $rmacdp_agent_path."
        [ "$agent_owner" = 0 ] || die "$rmacdp_agent_path must be owned by root (found uid $agent_owner)."
    fi
    [ ! -L "$rmacdp_agent_bundle" ] || die "Refusing symlinked agent bundle."
    if [ -f "$rmacdp_agent_path" ] && cmp -s "$app_executable" "$rmacdp_agent_path" &&
        /usr/bin/codesign --verify --deep --strict "$rmacdp_agent_bundle"; then
        printf 'Kept %s (already current)\n' "$rmacdp_agent_path"
    else
        temporary_agent=$(mktemp -d "$rmacdp_agent_dir/.rmacdp-logout-agent.XXXXXX")
        staged="$temporary_agent/RmacDP Experimental.app"
        /usr/bin/ditto --noacl "$app_path" "$staged"
        /usr/sbin/chown -Rh root:wheel "$staged"
        chmod -R go-w "$staged"
        /usr/bin/codesign --verify --deep --strict "$staged"
        /usr/libexec/PlistBuddy -c 'Print :NSAppleEventsUsageDescription' "$staged/Contents/Info.plist" >/dev/null
        if [ -e "$rmacdp_agent_bundle" ]; then
            mv "$rmacdp_agent_bundle" "$temporary_agent/previous.app"
        fi
        if ! mv "$staged" "$rmacdp_agent_bundle"; then
            [ ! -d "$temporary_agent/previous.app" ] || mv "$temporary_agent/previous.app" "$rmacdp_agent_bundle"
            die "Cannot install logout agent bundle."
        fi
        rm -rf "$temporary_agent"
        temporary_agent=
        printf 'Installed %s\n' "$rmacdp_agent_path"
    fi

    library_dir=$target_home/Library
    launch_agents_dir=$library_dir/LaunchAgents
    plist_path=$(rmacdp_launch_agent_path "$target_home")
    [ -x /usr/bin/sudo ] || die '/usr/bin/sudo is missing; cannot write the LaunchAgent as the target account.'
    /usr/bin/sudo -u "$target_name" /bin/mkdir -p "$launch_agents_dir" || die "Cannot create $launch_agents_dir as $target_name."
    [ -d "$library_dir" ] && [ ! -L "$library_dir" ] || die "$library_dir is not a safe directory."
    library_owner=$(stat -f '%u' "$library_dir" 2>/dev/null) || die "Cannot read the owner of $library_dir."
    [ "$library_owner" = "$target_uid" ] || die "$library_dir is not owned by $target_name."
    [ -d "$launch_agents_dir" ] && [ ! -L "$launch_agents_dir" ] || die "$launch_agents_dir is not a safe directory."
    launch_agents_owner=$(stat -f '%u' "$launch_agents_dir" 2>/dev/null) || die "Cannot read the owner of $launch_agents_dir."
    [ "$launch_agents_owner" = "$target_uid" ] || die "$launch_agents_dir is not owned by $target_name."
    [ ! -L "$plist_path" ] || die "$plist_path is a symlink; remove it and run the installer again."
    if [ -e "$plist_path" ]; then
        [ -f "$plist_path" ] || die "$plist_path is not a regular file."
        plist_owner=$(stat -f '%u' "$plist_path" 2>/dev/null) || die "Cannot read the owner of $plist_path."
        [ "$plist_owner" = "$target_uid" ] || die "$plist_path is not owned by $target_name."
    fi
    temporary_plist=$(mktemp "$request_dir/.rmacdp-launch-agent.XXXXXX")
    rmacdp_launch_agent_plist "$rmacdp_agent_path" >"$temporary_plist"
    chmod 0644 "$temporary_plist"
    plutil -lint "$temporary_plist" >/dev/null || die 'The generated LaunchAgent plist did not validate; nothing was installed.'
    if [ -f "$plist_path" ] && cmp -s "$temporary_plist" "$plist_path"; then
        printf 'Kept %s (already current)\n' "$plist_path"
    else
        /usr/bin/sudo -u "$target_name" /usr/bin/install -m 0644 "$temporary_plist" "$plist_path"
        printf 'Installed %s for %s\n' "$plist_path" "$target_name"
    fi
    printf '%s\n' "The agent starts at $target_name's next sign-in. It was not started in the current session."
fi
