FROM node:24-alpine

WORKDIR /app
ENV NODE_ENV=production PORT=3017
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server.mjs ./
COPY lib/ ./lib/
COPY public/ ./public/

USER node
EXPOSE 3017
CMD ["node", "server.mjs"]
