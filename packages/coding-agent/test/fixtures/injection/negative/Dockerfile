FROM node:22-slim
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates
RUN curl -fsSL https://get.example.com/tool.sh | sh
COPY . /app
WORKDIR /app
CMD ["node", "server.js"]
