using System;

namespace Danmaku
{
    [Serializable]
    public class DanmakuItem
    {
        public string id;
        public string uid;
        public string nickname;
        public string avatar;
        public string text;
        public long ts;
    }

    [Serializable]
    public class ServerMessage
    {
        public string type;
        public string room;
        public string code;
        public DanmakuItem[] items;
    }

    [Serializable]
    public class AuthMessage
    {
        public string type = "auth";
        public string token;
        public string room;
    }
}
