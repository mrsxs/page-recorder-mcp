# 数据上报中心。在 server/ 目录里 docker compose up -d --build，见 README.md
FROM node:24-alpine

ENV NODE_ENV=production \
    PORT=17330 \
    DATA_DIR=/data

WORKDIR /app
# 零依赖，不用 npm install；代码归 root，运行用户 node 改不了它
COPY package.json index.js backup.js healthcheck.js ./
COPY lib ./lib
COPY public ./public

# COPY 会照搬源文件的权限：NAS 上解压出来的常是只有属主能读，运行用户 node 就读不了代码，这里统一成人人可读、只有 root 能写。
# 数据目录只给运行用户（node，uid 1000）：库里有 Key 全文和未脱敏的买家数据
RUN chmod -R a+rX,go-w /app && mkdir -p /data && chown node:node /data && chmod 700 /data
USER node
VOLUME ["/data"]
EXPOSE 17330

# 开了 HTTPS（TLS_CERT、TLS_KEY）也能查：healthcheck.js 自己判断走 http 还是 https
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD ["node", "healthcheck.js"]

# node:sqlite 在 Node 24 上还会打一行「实验性功能」的提醒，关掉免得日志里每次启动都有
CMD ["node", "--disable-warning=ExperimentalWarning", "index.js"]
