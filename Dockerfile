FROM node:22-alpine

RUN apk add --no-cache poppler-utils

WORKDIR /app
COPY package.json LICENSE README.md server.json ./
COPY bin ./bin
COPY src ./src

ENTRYPOINT ["node", "/app/bin/unraster-mcp.mjs"]
