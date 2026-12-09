FROM golang:1.23-alpine AS build
WORKDIR /src
COPY go.mod ping.go ./
COPY cmd ./cmd
RUN CGO_ENABLED=0 go build -trimpath -o /probe ./cmd/nas-probe

FROM alpine:3.22
RUN apk add --no-cache ca-certificates iputils-ping
COPY --from=build /probe /usr/local/bin/nas-probe
ENTRYPOINT ["nas-probe"]
