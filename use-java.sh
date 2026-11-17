#!/bin/sh
# 在 turn-pi 容器内临时切换 JDK 版本。
#
# 用法:
#   use-java                          # 查看当前版本与可选项
#   eval "$(use-java 21)"             # 切到 JDK 21（当前 shell 生效）
#   eval "$(use-java 17)" && javac -version
#
# 说明: 子进程无法修改父 shell 的环境变量，所以本脚本不做"原地切换"，
# 而是输出可 eval 的 export 语句，由调用方 eval 应用。
#
# 若要改默认版本（对所有新进程生效），改 docker-compose.yml 的 JAVA_VERSION
# 后重启容器: docker compose up -d --force-recreate

JAVA_VERSION="${1:-}"

print_usage() {
    echo "当前 JAVA_HOME: ${JAVA_HOME:-<未设置>}"
    if command -v java >/dev/null 2>&1; then
        echo "当前 java: $(java -version 2>&1 | grep -v 'Picked up' | head -n1)"
    fi
    echo ""
    echo "可用 JDK:"
    for pair in "8:/opt/jdk8" "17:/opt/jdk17" "21:/opt/jdk21"; do
        v="${pair%%:*}"; home="${pair#*:}"
        if [ -x "$home/bin/java" ]; then
            desc=$("$home/bin/java" -version 2>&1 | grep -v 'Picked up' | head -n1)
            echo "  $v  ->  $home   ($desc)"
        else
            echo "  $v  ->  $home   [未挂载]"
        fi
    done
    echo ""
    echo "用法: eval \"\$(use-java <8|17|21>)\""
}

case "$JAVA_VERSION" in
    ""|-h|--help|help)
        print_usage
        exit 0
        ;;
esac

case "$JAVA_VERSION" in
    8|1.8) HOME_DIR=/opt/jdk8  ;;
    17)    HOME_DIR=/opt/jdk17 ;;
    21)    HOME_DIR=/opt/jdk21 ;;
    *)
        echo "use-java: 不支持的版本 '$JAVA_VERSION'（可选: 8 / 17 / 21）" >&2
        exit 1
        ;;
esac

if [ ! -x "$HOME_DIR/bin/java" ]; then
    echo "use-java: $HOME_DIR 不存在或不可执行，请确认宿主机 /data/jdk 已挂载" >&2
    exit 1
fi

# 输出可直接 eval 的环境设置。
cat <<EOF
export JAVA_HOME=$HOME_DIR
export JRE_HOME=$([ -d "$HOME_DIR/jre" ] && echo "$HOME_DIR/jre" || echo "$HOME_DIR")
export PATH=$HOME_DIR/bin:\$PATH
EOF
