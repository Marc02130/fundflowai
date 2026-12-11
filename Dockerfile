# Node 26 is the active LTS (EOL 2029-04-30). Node 20 reached EOL on 2026-04-30.
# Alpine 3.25 reaches EOL on 2028-11-01. node:26-alpine currently resolves to this image.
FROM node:26-alpine3.25 AS development-dependencies-env
COPY package.json package-lock.json /app/
WORKDIR /app
RUN npm ci

FROM node:26-alpine3.25 AS production-dependencies-env
COPY package.json package-lock.json /app/
WORKDIR /app
RUN npm ci --omit=dev

FROM node:26-alpine3.25 AS build-env
COPY . /app/
COPY --from=development-dependencies-env /app/node_modules /app/node_modules
WORKDIR /app
RUN npm run build

# The Vite build writes dist/. npm start runs vite preview, which is installed
# with the development dependencies. The production install still runs so a
# broken production dependency set fails the image build.
FROM node:26-alpine3.25
WORKDIR /app
COPY package.json package-lock.json vite.config.ts /app/
COPY --from=production-dependencies-env /app/package-lock.json /app/package-lock.json
COPY --from=development-dependencies-env /app/node_modules /app/node_modules
COPY --from=build-env /app/dist /app/dist
CMD ["npm", "run", "start"]
