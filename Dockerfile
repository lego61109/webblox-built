# The Wisp server (and /blox/) from server.ts, for free hosts such as Render.
# It only connects to Roblox (roblox.com, rbxcdn.com, robloxlabs.com on 443).
FROM oven/bun:1-alpine
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY server.ts ./
COPY server ./server
COPY webblox ./webblox
# Listen on every interface; the host sets PORT.
ENV HOST=0.0.0.0 PORT=8080
EXPOSE 8080
CMD ["bun", "server.ts"]
