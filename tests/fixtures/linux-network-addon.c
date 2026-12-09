#include <arpa/inet.h>
#include <node_api.h>
#include <stdbool.h>
#include <stdint.h>
#include <sys/socket.h>
#include <unistd.h>

static napi_value send_loopback(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2];
    uint32_t port;
    bool udp;
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok ||
        argc != 2 ||
        napi_get_value_uint32(env, args[0], &port) != napi_ok ||
        port == 0 || port > UINT16_MAX ||
        napi_get_value_bool(env, args[1], &udp) != napi_ok) {
        napi_throw_type_error(env, NULL, "expected a loopback port and an UDP flag");
        return NULL;
    }

    int fd = socket(AF_INET, udp ? SOCK_DGRAM : SOCK_STREAM, 0);
    if (fd < 0) {
        napi_throw_error(env, NULL, "socket failed");
        return NULL;
    }
    struct sockaddr_in target = {
        .sin_family = AF_INET,
        .sin_port = htons((uint16_t)port),
        .sin_addr.s_addr = htonl(INADDR_LOOPBACK),
    };
    const struct sockaddr *address = (const struct sockaddr *)&target;
    static const char message[] = "native";
    bool success = udp
        ? sendto(fd, message, sizeof(message) - 1, 0, address, sizeof(target)) >= 0
        : connect(fd, address, sizeof(target)) == 0;
    close(fd);

    napi_value result;
    if (napi_get_boolean(env, success, &result) != napi_ok) return NULL;
    return result;
}

NAPI_MODULE_INIT() {
    napi_value callback;
    if (napi_create_function(env, "sendLoopback", NAPI_AUTO_LENGTH, send_loopback, NULL, &callback) != napi_ok ||
        napi_set_named_property(env, exports, "sendLoopback", callback) != napi_ok)
        return NULL;
    return exports;
}
