#!/bin/bash
# Single administrator-prompt setup for a secondary RmacDP macOS account.
#
# Invoked by RmacDP through `osascript ... with administrator privileges`, so
# this script runs as root and must never leave a plaintext password file behind.

RMACDP_QS_SCRIPT_DIR=${RMACDP_QS_SCRIPT_DIR:-$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)}
RMACDP_QS_PASSWORD_FILE=''

# rmacdp_qs_shred_file overwrites a regular file before unlinking it; a symlink
# is unlinked without touching its target.
rmacdp_qs_shred_file() {
    local file=$1 size
    [[ -n "$file" ]] || return 0
    if [[ -L "$file" ]]; then
        /bin/rm -f -- "$file" 2>/dev/null || true
        return 0
    fi
    [[ -f "$file" ]] || return 0
    size=$(/usr/bin/stat -f '%z' "$file" 2>/dev/null || printf '0')
    if [[ "$size" =~ ^[0-9]+$ ]] && (( size > 0 )); then
        /usr/bin/dd if=/dev/zero of="$file" bs=1 count="$size" conv=notrunc status=none 2>/dev/null \
            || : >"$file" 2>/dev/null || true
    fi
    /bin/rm -f -- "$file" 2>/dev/null || true
}

# rmacdp_qs_cleanup is the EXIT trap: never leave the temp password file behind.
rmacdp_qs_cleanup() {
    local file=${RMACDP_QS_PASSWORD_FILE:-}
    RMACDP_QS_PASSWORD_FILE=''
    [[ -n "$file" ]] && rmacdp_qs_shred_file "$file"
    return 0
}
trap rmacdp_qs_cleanup EXIT

rmacdp_qs_die() {
    printf 'error: %s\n' "$*" >&2
    exit 1
}

# rmacdp_qs_validate_name NAME
# Plain macOS short name: starts with a letter, at most 31 safe characters.
# root is rejected separately, including case variants.
rmacdp_qs_validate_name() {
    [[ "$1" =~ ^[A-Za-z][A-Za-z0-9._-]{0,30}$ ]] || return 1
    case "$1" in
        [Rr][Oo][Oo][Tt]) return 1 ;;
    esac
    return 0
}

# rmacdp_qs_validate_fullname NAME
# Non-empty, <= 64 characters, no control characters.
rmacdp_qs_validate_fullname() {
    local LC_ALL=C
    local name=$1
    [[ -n "$name" ]] || return 1
    (( ${#name} <= 64 )) || return 1
    [[ "$name" != *[[:cntrl:]]* ]]
}

# rmacdp_qs_parse_args ARGS...
# Populates RMACDP_QS_* globals; rejects unknown, duplicate, or valueless flags.
rmacdp_qs_parse_args() {
    RMACDP_QS_TARGET=''
    RMACDP_QS_INVOKER=''
    RMACDP_QS_CREATE_USER=0
    RMACDP_QS_PASSWORD_FILE=''
    RMACDP_QS_FULL_NAME=''
    RMACDP_QS_ENABLE_SHARING=0
    RMACDP_QS_LITE_DESKTOP=0
    RMACDP_QS_INSTALL_LOGOUT=0
    RMACDP_QS_AGENT_APP=''
    local seen_target=0 seen_invoker=0 seen_password_file=0 seen_full_name=0 seen_agent_app=0
    while (( $# > 0 )); do
        case "$1" in
            --target)
                (( $# >= 2 && seen_target == 0 )) || return 1
                seen_target=1; RMACDP_QS_TARGET=$2; shift 2 ;;
            --invoker)
                (( $# >= 2 && seen_invoker == 0 )) || return 1
                seen_invoker=1; RMACDP_QS_INVOKER=$2; shift 2 ;;
            --create-user)
                (( RMACDP_QS_CREATE_USER == 0 )) || return 1
                RMACDP_QS_CREATE_USER=1; shift ;;
            --password-file)
                (( $# >= 2 && seen_password_file == 0 )) || return 1
                seen_password_file=1; RMACDP_QS_PASSWORD_FILE=$2; shift 2 ;;
            --full-name)
                (( $# >= 2 && seen_full_name == 0 )) || return 1
                seen_full_name=1; RMACDP_QS_FULL_NAME=$2; shift 2 ;;
            --enable-sharing)
                (( RMACDP_QS_ENABLE_SHARING == 0 )) || return 1
                RMACDP_QS_ENABLE_SHARING=1; shift ;;
            --lite-desktop)
                (( RMACDP_QS_LITE_DESKTOP == 0 )) || return 1
                RMACDP_QS_LITE_DESKTOP=1; shift ;;
            --install-logout)
                (( RMACDP_QS_INSTALL_LOGOUT == 0 )) || return 1
                RMACDP_QS_INSTALL_LOGOUT=1; shift ;;
            --agent-app)
                (( $# >= 2 && seen_agent_app == 0 )) || return 1
                seen_agent_app=1; RMACDP_QS_AGENT_APP=$2; shift 2 ;;
            *) return 1 ;;
        esac
    done
    return 0
}

# rmacdp_qs_plan_actions
# Prints enabled actions in the order they must be executed.
rmacdp_qs_plan_actions() {
    (( RMACDP_QS_CREATE_USER )) && printf '%s\n' create-user
    (( RMACDP_QS_ENABLE_SHARING )) && printf '%s\n' enable-sharing
    (( RMACDP_QS_LITE_DESKTOP )) && printf '%s\n' lite-desktop
    (( RMACDP_QS_INSTALL_LOGOUT )) && printf '%s\n' install-logout
    return 0
}

# rmacdp_qs_read_password_file PATH INVOKER [OUT_VAR]
# Checks file type, mode 600, and ownership, reads the password into OUT_VAR
# (default: RMACDP_QS_PASSWORD), and shreds the file immediately on success or
# error. Never prints the password.
rmacdp_qs_read_password_file() {
    local file=$1 invoker=$2 out=${3:-RMACDP_QS_PASSWORD} invoker_uid owner mode password
    RMACDP_QS_PASSWORD_FILE=$file
    [[ -L "$file" || ! -f "$file" ]] && { rmacdp_qs_cleanup; return 1; }
    mode=$(/usr/bin/stat -f '%Lp' "$file" 2>/dev/null) || { rmacdp_qs_cleanup; return 1; }
    [[ "$mode" == '600' ]] || { rmacdp_qs_cleanup; return 1; }
    invoker_uid=$(id -u "$invoker" 2>/dev/null) || { rmacdp_qs_cleanup; return 1; }
    owner=$(/usr/bin/stat -f '%u' "$file" 2>/dev/null) || { rmacdp_qs_cleanup; return 1; }
    [[ "$owner" == "$invoker_uid" || "$owner" == '0' ]] || { rmacdp_qs_cleanup; return 1; }
    password=$(<"$file") || { rmacdp_qs_cleanup; return 1; }
    [[ -n "$password" ]] || { rmacdp_qs_cleanup; return 1; }
    printf -v "$out" '%s' "$password"
    rmacdp_qs_cleanup
    return 0
}

# rmacdp_qs_resolve_sibling BUNDLED_REL ROOT_REL [file|dir]
# Prefers the app bundle layout, falls back to the repository-root layout.
rmacdp_qs_resolve_sibling() {
    local bundled_rel=$1 root_rel=$2 kind=${3:-file}
    local script_dir=${RMACDP_QS_SCRIPT_DIR:-} candidate
    for candidate in "$script_dir/$bundled_rel" "$script_dir/$root_rel"; do
        if [[ "$kind" == dir ]]; then
            if [[ -d "$candidate" && ! -L "$candidate" && -r "$candidate" ]]; then
                printf '%s\n' "$candidate"
                return 0
            fi
        else
            if [[ -f "$candidate" && ! -L "$candidate" && -r "$candidate" && -x "$candidate" ]]; then
                printf '%s\n' "$candidate"
                return 0
            fi
        fi
    done
    return 1
}

# rmacdp_qs_screensharing_running
rmacdp_qs_screensharing_running() {
    launchctl print system/com.apple.screensharing 2>/dev/null \
        | /usr/bin/grep -q 'state = running'
}

# rmacdp_qs_enable_sharing TARGET INVOKER
# Turns on Screen Sharing and grants both the target and the invoking owner.
rmacdp_qs_enable_sharing() {
    local target=$1 invoker=$2
    local group=com.apple.access_screensharing
    local daemon=/System/Library/LaunchDaemons/com.apple.screensharing.plist
    launchctl enable system/com.apple.screensharing || return 1
    if ! rmacdp_qs_screensharing_running; then
        if ! launchctl load -w "$daemon" 2>/dev/null; then
            launchctl bootstrap system "$daemon" 2>/dev/null || true
        fi
        launchctl kickstart -k system/com.apple.screensharing 2>/dev/null || true
    fi
    if ! dseditgroup -o check "$group" >/dev/null 2>&1; then
        dseditgroup -o create "$group" >/dev/null 2>&1 || return 1
    fi
    # Adding the first allowed user switches Screen Sharing to restricted mode,
    # so the invoking owner must be a member too or they get locked out.
    dseditgroup -o edit -a "$target" -t user "$group" || return 1
    if ! dseditgroup -o checkmember -m "$invoker" "$group" >/dev/null 2>&1; then
        dseditgroup -o edit -a "$invoker" -t user "$group" || return 1
    fi
}

main() {
    set -euo pipefail
    rmacdp_qs_parse_args "$@" || rmacdp_qs_die 'invalid arguments; expected --target NAME --invoker NAME and at least one action'

    [[ -n "$RMACDP_QS_TARGET" && -n "$RMACDP_QS_INVOKER" ]] \
        || rmacdp_qs_die '--target and --invoker are required'
    rmacdp_qs_validate_name "$RMACDP_QS_TARGET" \
        || rmacdp_qs_die "invalid --target short name: $RMACDP_QS_TARGET"
    rmacdp_qs_validate_name "$RMACDP_QS_INVOKER" \
        || rmacdp_qs_die "invalid --invoker short name: $RMACDP_QS_INVOKER"
    local target_lower invoker_lower
    target_lower=$(printf '%s' "$RMACDP_QS_TARGET" | /usr/bin/tr '[:upper:]' '[:lower:]')
    invoker_lower=$(printf '%s' "$RMACDP_QS_INVOKER" | /usr/bin/tr '[:upper:]' '[:lower:]')
    [[ "$target_lower" != "$invoker_lower" ]] \
        || rmacdp_qs_die '--target must differ from --invoker'
    [[ "$target_lower" != root ]] \
        || rmacdp_qs_die '--target must not be root'

    [[ "$(id -u)" == '0' ]] || rmacdp_qs_die 'quick-setup.sh must run as root'

    local actions
    actions=$(rmacdp_qs_plan_actions)
    [[ -n "$actions" ]] || rmacdp_qs_die 'at least one action flag is required (--create-user, --enable-sharing, --lite-desktop, --install-logout)'

    local full_name=$RMACDP_QS_TARGET
    if [[ -n "$RMACDP_QS_FULL_NAME" ]]; then
        rmacdp_qs_validate_fullname "$RMACDP_QS_FULL_NAME" \
            || rmacdp_qs_die '--full-name must be 1-64 characters without control characters'
        full_name=$RMACDP_QS_FULL_NAME
    fi

    if (( RMACDP_QS_CREATE_USER )); then
        [[ -n "$RMACDP_QS_PASSWORD_FILE" ]] \
            || rmacdp_qs_die '--create-user requires --password-file PATH'
        rmacdp_qs_read_password_file "$RMACDP_QS_PASSWORD_FILE" "$RMACDP_QS_INVOKER" \
            || rmacdp_qs_die 'invalid --password-file (must be a 0600 regular file owned by --invoker or root)'
    fi

    local action lite_script logout_script agent_app
    while IFS= read -r action; do
        case "$action" in
            create-user)
                if id -u "$RMACDP_QS_TARGET" >/dev/null 2>&1; then
                    rmacdp_qs_die "user already exists: $RMACDP_QS_TARGET (refusing to overwrite)"
                fi
                sysadminctl -addUser "$RMACDP_QS_TARGET" \
                    -fullName "$full_name" -password "$RMACDP_QS_PASSWORD"
                ;;
            enable-sharing)
                rmacdp_qs_enable_sharing "$RMACDP_QS_TARGET" "$RMACDP_QS_INVOKER"
                ;;
            lite-desktop)
                lite_script=$(rmacdp_qs_resolve_sibling '../LiteDesktop/optimize-second-account.sh' 'optimize-second-account.sh') \
                    || rmacdp_qs_die 'missing or unsafe optimize-second-account.sh sibling'
                /bin/bash "$lite_script" --apply "$RMACDP_QS_TARGET" --invoker "$RMACDP_QS_INVOKER"
                ;;
            install-logout)
                logout_script=$(rmacdp_qs_resolve_sibling '../LogoutSetup/install-logout-helper.sh' 'install-logout-helper.sh') \
                    || rmacdp_qs_die 'missing or unsafe install-logout-helper.sh sibling'
                if [[ -n "$RMACDP_QS_AGENT_APP" ]]; then
                    [[ -e "$RMACDP_QS_AGENT_APP" && ! -L "$RMACDP_QS_AGENT_APP" ]] \
                        || rmacdp_qs_die "missing or unsafe --agent-app: $RMACDP_QS_AGENT_APP"
                    agent_app=$RMACDP_QS_AGENT_APP
                else
                    agent_app=$(rmacdp_qs_resolve_sibling '../../Helpers/RmacDP Logout Agent.app' 'RmacDP Logout Agent.app' dir) \
                        || rmacdp_qs_die 'missing or unsafe RmacDP Logout Agent.app'
                fi
                /bin/bash "$logout_script" --agent "$RMACDP_QS_TARGET" "$agent_app" \
                    --invoker "$RMACDP_QS_INVOKER"
                ;;
        esac
    done <<< "$actions"
}

if [[ "${RMACDP_QUICK_SETUP_LIB_ONLY:-0}" != "1" ]]; then
    main "$@"
fi
