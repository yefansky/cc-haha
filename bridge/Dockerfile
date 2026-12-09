# syntax=docker/dockerfile:1

# cc-haha remote gateway —— 部署镜像（应用本身仍保持纯 Python 运行，不引入 Docker 运行时依赖）
# 端口：8080 网页/管理，8081 设备监听；数据挂在 /data 卷。
# 运行方式见 README 或 docker/README.md；首次部署先在同 /data 卷下创建管理员：
#   docker run --rm -it -v <data>:/data <image> -- admin-add admin --generate-password

FROM python:3.11-slim AS runtime

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PYTHONPATH=/app/src \
    CC_HAHA_GATEWAY_DATA_DIR=/data

WORKDIR /app

# 只安装固定哈希的运行时依赖（要求文件在 requirements/runtime.txt）
COPY requirements/runtime.txt requirements/runtime.txt
RUN python -m pip install --no-compile -r requirements/runtime.txt

# 应用源码与默认配置
COPY src/ src/
COPY gateway.ini gateway.ini
COPY docker/entrypoint.sh /usr/local/bin/gateway-entrypoint
RUN chmod +x /usr/local/bin/gateway-entrypoint

# 专用非 root 用户，拥有数据卷
RUN useradd --create-home --uid 10001 --shell /usr/sbin/nologin appuser \
    && mkdir -p /data \
    && chown -R appuser:appuser /app /data

USER appuser

# 网页 / 设备监听端口
EXPOSE 8080 8081

# 数据卷：账号、密钥校验值、session/csrf secret、SQLite 全落这里
VOLUME ["/data"]

ENTRYPOINT ["/usr/local/bin/gateway-entrypoint"]
CMD ["server"]