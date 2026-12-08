FROM node:20-slim
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY index.js ./
ENV DB_FILE=/data/mazare3.db
VOLUME /data
EXPOSE 8080
CMD ["node","index.js"]
