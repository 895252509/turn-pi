# turn-pi 容器内 Java 环境变量
#
# 结构与 deepseek-harness 容器一致：
#   - JDK 由宿主机 /data/jdk/temurin{8,17,21}（Adoptium Temurin，自包含完整 JDK）
#     bind mount 到容器内 /opt/jdk{8,17,21}:ro；
#   - 本文件挂载到 /etc/profile.d/java-env.sh，登录 shell 自动生效；
#   - 非登录 shell（pi 的 bash 工具、node 子进程）依赖 docker-compose.yml 里的
#     environment（JAVA_HOME / PATH ...）兜底；
#   - 临时切换版本用 /usr/local/bin/use-java。
#
# 为什么用 Temurin 而不是宿主机自带的 /usr/lib/jvm/*？
#   宿主机是 Ubuntu 24.04（glibc 2.39），容器是 Debian 12（glibc 2.36），
#   宿主机 JDK 的 libjli.so 要求 GLIBC_2.38，直接挂载会报
#     "version `GLIBC_2.38' not found (required by .../libjli.so)"；
#   且宿主机 java-21-openjdk 只有 JRE（bin 下无 javac），无法编译。
#   Temurin 针对老 glibc 构建，挂载后 java/javac 均可用。
#
# 可用 JDK：
#   /opt/jdk8   Temurin  8  (1.8.0_452)
#   /opt/jdk17  Temurin 17  (17.0.20.1)
#   /opt/jdk21  Temurin 21  (21.0.12.1 LTS)
#
# 切换默认版本：改 docker-compose.yml 的 JAVA_VERSION（8 / 17 / 21），
# 然后在 /workspace/turn-pi 执行 docker compose up -d --force-recreate。
# 单条命令临时切换（当前 shell 生效）：
#   eval "$(use-java 21)" && java -version
# 或
#   JAVA_HOME=/opt/jdk17 javac -version

# 默认 JDK 版本。保持 8 以兼容原有构建；如需 17/21 改这里。
JAVA_VERSION="${JAVA_VERSION:-8}"

case "$JAVA_VERSION" in
    8|1.8)  JAVA_HOME=/opt/jdk8  ;;
    17)     JAVA_HOME=/opt/jdk17 ;;
    21)     JAVA_HOME=/opt/jdk21 ;;
    *)      JAVA_HOME=/opt/jdk8  ;;
esac

# 挂载缺失时回退到默认目录，避免 JAVA_HOME 指向不存在的路径
[ -x "$JAVA_HOME/bin/java" ] || JAVA_HOME=/opt/jdk8

export JAVA_HOME
# JDK 9+ 取消了独立的 jre 子目录，JRE_HOME 仅 JDK 8 有意义
if [ -d "$JAVA_HOME/jre" ]; then
    export JRE_HOME="$JAVA_HOME/jre"
else
    export JRE_HOME="$JAVA_HOME"
fi

# tools.jar 仅 JDK 8 存在，对 lombok / maven-compiler fork 模式等老工具必要。
if [ -f "$JAVA_HOME/lib/tools.jar" ]; then
    export CLASSPATH="$JAVA_HOME/lib/tools.jar${CLASSPATH:+:$CLASSPATH}"
fi

# Maven：宿主机 /data/maven 挂载到 /opt/maven（挂载法，不重建镜像即可用 mvn），
# 本地仓库 /data/maven-repo 挂到 /root/.m2/repository，与 deepseek-harness 共用缓存。
if [ -x /opt/maven/bin/mvn ]; then
    export MAVEN_HOME=/opt/maven
    export M2_HOME="$MAVEN_HOME"
    export M2_REPO=/root/.m2/repository
    case ":$PATH:" in
        *":$MAVEN_HOME/bin:"*) ;;
        *) export PATH="$MAVEN_HOME/bin:$PATH" ;;
    esac
fi

# 保证 java/javac 优先解析到挂载进来的 JDK
case ":$PATH:" in
    *":$JAVA_HOME/bin:"*) ;;
    *) export PATH="$JAVA_HOME/bin:$PATH" ;;
esac

# 容器内 SecureRandom 需要显式随机数源，否则初始化可能很慢。
export JAVA_TOOL_OPTIONS="-Dfile.encoding=UTF-8 -Djava.security.egd=file:/dev/urandom"
