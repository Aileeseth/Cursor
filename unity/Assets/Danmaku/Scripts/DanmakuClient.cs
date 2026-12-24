using System;
using System.Text;
using System.Threading.Tasks;
using NativeWebSocket;
using UnityEngine;

namespace Danmaku
{
    /// <summary>
    /// 连接弹幕服务器的 /ws/screen，认证后接收批量下发的弹幕。
    /// 断线或长时间收不到任何消息（服务器每隔几秒会发心跳）时自动重连。
    /// 依赖 NativeWebSocket 2.x：https://github.com/endel/NativeWebSocket
    /// </summary>
    public class DanmakuClient : MonoBehaviour
    {
        [Tooltip("例如 wss://danmaku.example.com/ws/screen")]
        [SerializeField] private string serverUrl = "ws://localhost:3000/ws/screen";

        [Tooltip("房间号，留空为 default。要和 H5 链接里的 room 参数一致。")]
        [SerializeField] private string room = "";

        [Tooltip("服务器配置的 SCREEN_TOKEN")]
        [SerializeField] private string screenToken = "dev-screen-token";

        [Tooltip("超过这么多秒收不到任何消息就认为连接已断")]
        [SerializeField] private float silenceTimeout = 15f;

        [SerializeField] private float minRetryDelay = 1f;
        [SerializeField] private float maxRetryDelay = 10f;

        public event Action<DanmakuItem> DanmakuReceived;
        public event Action<bool> ConnectionChanged;

        public bool IsConnected { get; private set; }

        private WebSocket socket;
        private int generation;
        private float lastActivity;
        private float nextConnectAt;
        private float retryDelay;

        private void OnEnable()
        {
            Application.runInBackground = true;
            retryDelay = minRetryDelay;
            nextConnectAt = 0f;
        }

        private void OnDisable()
        {
            Drop();
        }

        private void Update()
        {
            float now = Time.realtimeSinceStartup;

            if (socket == null)
            {
                if (now >= nextConnectAt) Connect();
                return;
            }

            if (now - lastActivity > silenceTimeout)
            {
                Debug.LogWarning("[Danmaku] 长时间没有收到服务器消息，重新连接");
                Drop();
                ScheduleReconnect();
            }
        }

        private void Connect()
        {
            int gen = ++generation;
            lastActivity = Time.realtimeSinceStartup;

            WebSocket ws;
            try
            {
                ws = new WebSocket(serverUrl);
            }
            catch (Exception e)
            {
                Debug.LogError("[Danmaku] 服务器地址无效：" + e.Message);
                nextConnectAt = Time.realtimeSinceStartup + maxRetryDelay;
                return;
            }

            socket = ws;

            // 旧连接的回调可能在重连之后才到，用 generation 丢掉它们。
            ws.OnOpen += () =>
            {
                if (gen != generation) return;
                lastActivity = Time.realtimeSinceStartup;
                var auth = new AuthMessage { token = screenToken, room = room };
                Observe(() => ws.SendText(JsonUtility.ToJson(auth)));
            };

            ws.OnMessage += data =>
            {
                if (gen != generation) return;
                lastActivity = Time.realtimeSinceStartup;
                HandleMessage(data);
            };

            ws.OnError += message =>
            {
                if (gen != generation) return;
                Debug.LogWarning("[Danmaku] 连接出错：" + message);
            };

            ws.OnClose += code =>
            {
                if (gen != generation) return;
                socket = null;
                SetConnected(false);
                ScheduleReconnect();
            };

            Observe(ws.Connect);
        }

        private void HandleMessage(byte[] data)
        {
            ServerMessage message;
            try
            {
                message = JsonUtility.FromJson<ServerMessage>(Encoding.UTF8.GetString(data));
            }
            catch (Exception e)
            {
                Debug.LogWarning("[Danmaku] 无法解析服务器消息：" + e.Message);
                return;
            }

            if (message == null) return;

            switch (message.type)
            {
                case "ready":
                    retryDelay = minRetryDelay;
                    SetConnected(true);
                    Debug.Log("[Danmaku] 已连接，房间：" + message.room);
                    break;

                case "danmaku":
                    if (message.items == null) break;
                    foreach (DanmakuItem item in message.items)
                    {
                        if (item != null) DanmakuReceived?.Invoke(item);
                    }
                    break;

                case "error":
                    Debug.LogError("[Danmaku] 服务器拒绝连接（" + message.code + "），请检查 Screen Token 和房间号");
                    retryDelay = maxRetryDelay;
                    break;
            }
        }

        private void ScheduleReconnect()
        {
            nextConnectAt = Time.realtimeSinceStartup + retryDelay;
            retryDelay = Mathf.Min(retryDelay * 2f, maxRetryDelay);
        }

        private void Drop()
        {
            WebSocket ws = socket;
            if (ws == null) return;

            generation++;
            socket = null;
            SetConnected(false);

            // 连接可能已经半死不活，走正常的关闭握手会一直等对端回应，所以直接取消。
            try
            {
                ws.CancelConnection();
            }
            catch (Exception e)
            {
                Debug.LogWarning("[Danmaku] 关闭连接时出错：" + e.Message);
            }
        }

        private void SetConnected(bool value)
        {
            if (IsConnected == value) return;
            IsConnected = value;
            ConnectionChanged?.Invoke(value);
        }

        // WebGL 下 Connect 和 SendText 会同步抛异常，原生平台则可能在 Task 里失败，这里统一接住。
        private static async void Observe(Func<Task> action)
        {
            try
            {
                await action();
            }
            catch (Exception e)
            {
                Debug.LogWarning("[Danmaku] " + e.Message);
            }
        }
    }
}
