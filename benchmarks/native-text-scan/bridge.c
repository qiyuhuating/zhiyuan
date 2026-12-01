#include <node_api.h>
#include <stdint.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdlib.h>

typedef struct {
    uint64_t lines, han, non_whitespace, words, checkpoints;
} Counts;
extern size_t zhiyuan_ascii_index_tokens(const uint8_t *,size_t,uint8_t *);
extern bool zhiyuan_scan(const uint8_t *, size_t, uint32_t *, size_t, Counts *, uint32_t);

#define CHECK(call) do { if ((call) != napi_ok) { napi_throw_error(env, NULL, "Native scan bridge failed"); return NULL; } } while (0)
static napi_value scan_mode(napi_env env, napi_callback_info info, uint32_t mode) {
    size_t argc = 1, len = 0;
    napi_value arg, result, offsets, value;
    void *data, *out;
    bool is_buffer;
    CHECK(napi_get_cb_info(env, info, &argc, &arg, NULL, NULL));
    if (argc != 1) { napi_throw_type_error(env, NULL, "Expected one Buffer"); return NULL; }
    CHECK(napi_is_buffer(env, arg, &is_buffer));
    if (!is_buffer) { napi_throw_type_error(env, NULL, "Expected Buffer"); return NULL; }
    CHECK(napi_get_buffer_info(env, arg, &data, &len));
    if (len > UINT32_MAX) { napi_throw_range_error(env, NULL, "Experiment supports at most 4 GiB"); return NULL; }
    size_t capacity = len / 128 + 1;
    // Use an aligned ArrayBuffer, with a typed view restricted to the actual checkpoints.
    CHECK(napi_create_arraybuffer(env, capacity * sizeof(uint32_t), &out, &offsets));
    Counts counts;
    if (!zhiyuan_scan(data, len, out, capacity, &counts, mode)) {
        napi_throw_error(env, NULL, "Native scan rejected input"); return NULL;
    }
    CHECK(napi_create_object(env, &result));
    const char *names[] = {"lineCount","hanCharacters","nonWhitespaceCharacters","englishWords"};
    const uint64_t values[] = {counts.lines,counts.han,counts.non_whitespace,counts.words};
    for (size_t i = 0; i < 4; i++) {
        CHECK(napi_create_double(env, (double)values[i], &value));
        CHECK(napi_set_named_property(env, result, names[i], value));
    }
    CHECK(napi_create_typedarray(env, napi_uint32_array, (size_t)counts.checkpoints, offsets, 0, &value));
    CHECK(napi_set_named_property(env, result, "offsets", value));
    return result;
}
static napi_value scan(napi_env env, napi_callback_info info) { return scan_mode(env, info, 0); }
static napi_value scan_portable(napi_env env, napi_callback_info info) { return scan_mode(env, info, 1); }
static napi_value scan_optimized(napi_env env, napi_callback_info info) { return scan_mode(env, info, 2); }
static napi_value tokenize_ascii(napi_env env,napi_callback_info info) {
    size_t argc=1,len=0; napi_value arg,value; void *data; bool is_buffer;
    CHECK(napi_get_cb_info(env,info,&argc,&arg,NULL,NULL));
    if(argc!=1){napi_throw_type_error(env,NULL,"Expected one Buffer");return NULL;}
    CHECK(napi_is_buffer(env,arg,&is_buffer));
    if(!is_buffer){napi_throw_type_error(env,NULL,"Expected Buffer");return NULL;}
    CHECK(napi_get_buffer_info(env,arg,&data,&len));
    if(len>64*1024*1024){napi_throw_range_error(env,NULL,"Text exceeds native tokenizer limit");return NULL;}
    uint8_t *out=(uint8_t*)malloc(len?len:1);
    if(!out){napi_throw_error(env,NULL,"Native tokenizer allocation failed");return NULL;}
    size_t n=zhiyuan_ascii_index_tokens(data,len,out);
    napi_status status=n==SIZE_MAX?napi_get_null(env,&value):napi_create_string_utf8(env,(const char*)out,n,&value);
    free(out);
    CHECK(status);
    return value;
}
NAPI_MODULE_INIT() {
    napi_value fn;
    CHECK(napi_create_function(env, "scan", NAPI_AUTO_LENGTH, scan, NULL, &fn));
    CHECK(napi_set_named_property(env, exports, "scan", fn));
    CHECK(napi_create_function(env, "scanPortable", NAPI_AUTO_LENGTH, scan_portable, NULL, &fn));
    CHECK(napi_set_named_property(env, exports, "scanPortable", fn));
    CHECK(napi_create_function(env, "scanOptimized", NAPI_AUTO_LENGTH, scan_optimized, NULL, &fn));
    CHECK(napi_set_named_property(env, exports, "scanOptimized", fn));
    CHECK(napi_create_function(env,"tokenizeAscii",NAPI_AUTO_LENGTH,tokenize_ascii,NULL,&fn));
    CHECK(napi_set_named_property(env,exports,"tokenizeAscii",fn));
    return exports;
}
