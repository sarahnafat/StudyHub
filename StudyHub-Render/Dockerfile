FROM node:24-alpine
WORKDIR /app
COPY package.json server.js index.html app.js style.css ./
ENV NODE_ENV=production
ENV PORT=4173
ENV STUDYHUB_DATA_DIR=/data
EXPOSE 4173
CMD ["node", "server.js"]
