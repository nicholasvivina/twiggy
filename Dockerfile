FROM node:24-bookworm-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY public ./public
COPY twiggy_genie_v1/*.json ./twiggy_genie_v1/
RUN mkdir /data && chown node:node /data
USER node
ENV NODE_ENV=production DATABASE_PATH=/data/twiggy.sqlite PORT=3000
EXPOSE 3000
CMD ["npm", "start"]
