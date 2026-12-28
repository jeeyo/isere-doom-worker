# The router's Linux build, for the cluster: it takes the games the boards can't (deploy/).
#   git submodule update --init isere && git -C isere submodule update --init \
#     3rdparty/FreeRTOS 3rdparty/quickjs 3rdparty/jerryscript 3rdparty/mbedtls
#   docker build -t isere-doom-worker .
FROM ubuntu:24.04 AS build
RUN apt-get update && apt-get install -y --no-install-recommends build-essential cmake git xxd
WORKDIR /src
COPY . .
ARG BUILD_ID=image
RUN cmake -B /build -DJS_RUNTIME=quickjs -DISERE_BUILD_ID="$BUILD_ID" && cmake --build /build -j"$(nproc)"

FROM ubuntu:24.04
COPY --from=build /build/isere_doom_worker /usr/local/bin/
USER 65534:65534
EXPOSE 8080
ENTRYPOINT ["isere_doom_worker"]
