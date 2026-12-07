# Agentrix shell integration for zsh, the local terminal on macOS.
# zsh starts with ZDOTDIR pointing at a folder of stub start-up files (written by electron/zsh-terminal.cjs);
# each stub sources this file with its phase. The user's own .zshenv, .zprofile and .zshrc run first, unchanged,
# and their .zlogin after us. Then this adds what bootstrap.ps1 adds to PowerShell: a report at every prompt. No user
# file is modified, and every program typed here runs as it would in any other terminal.
# Phases: zshenv, zprofile (source the user's file and hand back to the next stub), zshrc (source the user's
# file, then set up this terminal).

# The user's own start-up folder: what their .zshenv chose, else what Agentrix was started with, else HOME.
__pg_user_zdotdir=${__pg_user_zdotdir:-${AGENTRIX_USER_ZDOTDIR:-$HOME}}
__pg_zdotdir=${__pg_zdotdir:-$ZDOTDIR}

if [[ $1 == zshenv || $1 == zprofile ]]; then
  ZDOTDIR=$__pg_user_zdotdir
  [[ -r $ZDOTDIR/.$1 ]] && builtin source "$ZDOTDIR/.$1"
  __pg_user_zdotdir=$ZDOTDIR
  ZDOTDIR=$__pg_zdotdir
  return 0
fi

ZDOTDIR=$__pg_user_zdotdir
# /etc/zshrc chose the history file while ZDOTDIR still named Agentrix's folder.
[[ $HISTFILE == $__pg_zdotdir/* ]] && HISTFILE=$ZDOTDIR/.zsh_history
[[ -r $ZDOTDIR/.zshrc ]] && builtin source "$ZDOTDIR/.zshrc"
# zsh reads .zlogin from ZDOTDIR next: the user's own. A shell started from this one starts like any other.
if [[ $__pg_user_zdotdir == $HOME && -z $AGENTRIX_USER_ZDOTDIR ]]; then unset ZDOTDIR; else export ZDOTDIR=$__pg_user_zdotdir; fi

# What Agentrix passed in, kept in this shell only; programs started here do not inherit it.
typeset -g __pg_socket=$AGENTRIX_SOCKET __pg_project=$AGENTRIX_PROJECT_ID __pg_key=$AGENTRIX_SESSION_KEY __pg_start=$AGENTRIX_START_DIR
typeset -gi __pg_sequence=0
unset AGENTRIX_SOCKET AGENTRIX_PROJECT_ID AGENTRIX_SESSION_KEY AGENTRIX_NODE AGENTRIX_EVENT_HELPER AGENTRIX_START_DIR AGENTRIX_USER_ZDOTDIR AGENTRIX_ACCOUNT_BASELINE
unset AGENTRIX_BOOTSTRAP AGENTRIX_DISPATCH_DEPTH AGENTRIX_RUN_ID AGENTRIX_RUN_PROOF AGENTRIX_SHIM_NODE
unset __pg_zdotdir __pg_user_zdotdir
zmodload zsh/net/socket 2>/dev/null
autoload -Uz add-zsh-hook

# A JSON string (also a TOML basic string) for $1, in REPLY.
__pg_json() {
  emulate -L zsh
  local value=$1 out= character
  value=${value//\\/\\\\}; value=${value//\"/\\\"}
  value=${value//$'\n'/\\n}; value=${value//$'\r'/\\r}; value=${value//$'\t'/\\t}
  if [[ $value == *[[:cntrl:]]* ]]; then
    for character in ${(s::)value}; do
      if [[ $character == [[:cntrl:]] ]]; then out+=$(printf '\\u%04x' "'$character"); else out+=$character; fi
    done
    value=$out
  fi
  REPLY="\"$value\""
}

# type: one line of JSON to Agentrix's socket, the event bootstrap.ps1 sends.
__pg_send() {
  emulate -L zsh
  (( ++__pg_sequence ))
  local project key cwd home codex=false
  __pg_json $__pg_project; project=$REPLY
  __pg_json $__pg_key; key=$REPLY
  __pg_json $PWD; cwd=$REPLY
  __pg_json ${CODEX_HOME:-$HOME/.codex}; home=$REPLY
  whence -p codex >/dev/null && codex=true
  local line="{\"v\":1,\"projectId\":$project,\"sessionKey\":$key,\"type\":\"$1\",\"sequence\":$__pg_sequence,"
  line+="\"codexAvailable\":$codex,\"codexHome\":$home,\"cwd\":$cwd}"
  ( zsocket $__pg_socket && print -r -u $REPLY -- $line ) 2>/dev/null
  return 0
}

__pg_precmd() { __pg_send shell-prompt }
add-zsh-hook precmd __pg_precmd

# The user's start-up files may have changed directory; the terminal opens where Agentrix asked.
[[ -n $__pg_start && -d $__pg_start ]] && builtin cd -q -- $__pg_start
print -P '%F{8}  AGENTRIX%f'
print
__pg_send shell-ready
