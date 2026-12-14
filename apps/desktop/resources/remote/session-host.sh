# FF-pane 远程会话（zsh / bash，docs/远程多平台与联机方式计划.md §10、§19）。
# 和 session-host.ps1 一样：一个常驻的 shell 从收件目录按顺序取命令（<序号>.cmd，UTF-8，取到就删），
# 在同一个 shell 里 eval（当前目录和变量会保留），输出按行写到标准输出：
#   @@FF ready <base64 当前目录>        起来了
#   @@FF outr <原样一行>                命令的输出（标准输出和标准错误合在一起，原样不编码）
#   @@FF done <base64 "退出码 True|False 当前目录">
#   @@FF fatal <base64 原因>            起不来
# 用法：zsh -l session-host.sh <收件目录> [起始目录]（bash 也一样）。只用 zsh 和 bash 都认的写法。
#
# 输出怎么走：命令的输出写进收件目录里的一条命名管道（out.fifo），一个一直开着的读取进程按行转出来；
# 命令跑完后主 shell 往同一条管道写一行结束标记，读取进程看到它就报 done。
# 主 shell 一直拿着管道的写端（文件描述符 3），所以命令起的后台程序之后再输出也不会因为没人读而被系统杀掉，
# 它们的输出照样转出来（算在之后的记录里）。命令从 /dev/null 读输入，免得卡住等输入。

ff_inbox="$1"
ff_start="$2"

ff_b64() {
  printf '%s' "$1" | base64 | tr -d '\r\n'
}

ff_emit() {
  printf '@@FF %s %s\n' "$1" "$(ff_b64 "$2")"
}

if [ -z "$ff_inbox" ] || [ ! -d "$ff_inbox" ]; then
  ff_emit fatal "收件目录不存在：$ff_inbox"
  exit 2
fi
# 命令会 cd 到别处：收件目录先换成绝对路径
ff_inbox="$(cd "$ff_inbox" && pwd)"
if [ -n "$ff_start" ] && [ -d "$ff_start" ]; then
  cd "$ff_start" || :
fi

ff_fifo="$ff_inbox/out.fifo"
rm -f "$ff_fifo"
if ! mkfifo "$ff_fifo"; then
  ff_emit fatal "建不了命名管道（mkfifo）：$ff_fifo"
  exit 3
fi
# 结束标记带一个这次会话才有的记号，命令自己的输出撞不上
ff_tok="${$}x$(date +%s)"
ff_mark="@@FFDONE${ff_tok}:"

# 读取进程：一直读到会话结束
(
  while IFS= read -r ff_line || [ -n "$ff_line" ]; do
    case "$ff_line" in
      *"$ff_mark"*)
        ff_pre="${ff_line%%"$ff_mark"*}"
        if [ -n "$ff_pre" ]; then
          printf '@@FF outr %s\n' "$ff_pre"
        fi
        printf '@@FF done %s\n' "$(ff_b64 "${ff_line#*"$ff_mark"}")"
        ;;
      *)
        printf '@@FF outr %s\n' "$ff_line"
        ;;
    esac
  done
) < "$ff_fifo" &
exec 3> "$ff_fifo"

ff_emit ready "$PWD"

ff_seq=1
ff_idle=0
while :; do
  ff_file="$ff_inbox/$ff_seq.cmd"
  if [ ! -f "$ff_file" ]; then
    # 收件目录被删了（会话关了）也退出：不然会一直空转下去，再也收不到命令
    if [ -f "$ff_inbox/stop" ] || [ ! -d "$ff_inbox" ]; then
      break
    fi
    # 空闲久了就看得慢一点（少起几个 sleep）
    ff_idle=$((ff_idle + 1))
    if [ "$ff_idle" -lt 60 ]; then
      sleep 0.08
    else
      sleep 0.3
      # 大约每 10 秒报一声还在：FF-pane 没了（崩了、被结束）就写不进去，跟着退出
      if [ $((ff_idle % 33)) -eq 0 ]; then
        printf '@@FF alive\n' || break
      fi
    fi
    continue
  fi
  ff_idle=0
  # 末尾的换行也要留着：先多读一个 x 再去掉
  ff_cmd="$(cat "$ff_file"; printf x)"
  ff_cmd="${ff_cmd%x}"
  rm -f "$ff_file"
  ff_seq=$((ff_seq + 1))
  eval "$ff_cmd" >&3 2>&3 < /dev/null
  ff_code=$?
  if [ "$ff_code" -eq 0 ]; then
    ff_ok=True
  else
    ff_ok=False
  fi
  printf '%s%s %s %s\n' "$ff_mark" "$ff_code" "$ff_ok" "$PWD" >&3
done
exec 3>&-
wait
