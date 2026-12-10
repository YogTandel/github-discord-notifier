FROM node:22-alpine

WORKDIR /app

# No runtime dependencies, so there is nothing to install.
COPY package.json ./
COPY src ./src

ENV NODE_ENV=production
ENV PORT=10000
EXPOSE 10000

USER node

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||10000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/server.js"]