using System;
using System.Collections;
using System.Collections.Generic;
using UnityEngine;
using UnityEngine.Networking;

namespace Danmaku
{
    /// <summary>
    /// 下载并缓存头像。同一个地址只下载一次，限制并发数；
    /// 缓存超出上限时只淘汰当前没有弹幕在用的贴图，避免屏幕上的头像突然消失。
    /// </summary>
    public class AvatarCache : MonoBehaviour
    {
        [SerializeField] private int maxEntries = 500;
        [SerializeField] private int maxConcurrentDownloads = 6;
        [SerializeField] private int timeoutSeconds = 10;

        [Tooltip("下载失败的地址在这么多秒内不再重试")]
        [SerializeField] private float retryFailedAfter = 60f;

        private const int MaxFailedEntries = 2000;

        private class Entry
        {
            public Texture2D texture;
            public int refs;
            public LinkedListNode<string> node;
        }

        private readonly Dictionary<string, Entry> entries = new Dictionary<string, Entry>();
        private readonly LinkedList<string> lru = new LinkedList<string>();
        private readonly Dictionary<string, List<Action<Texture2D>>> waiters =
            new Dictionary<string, List<Action<Texture2D>>>();
        private readonly Queue<string> downloadQueue = new Queue<string>();
        private readonly Dictionary<string, float> failedAt = new Dictionary<string, float>();
        private int running;

        /// <summary>
        /// 取头像。拿到贴图（非 null）的调用方用完后必须调用 Release；失败或地址无效时回调 null。
        /// 命中缓存时回调会同步执行。
        /// </summary>
        public void Acquire(string url, Action<Texture2D> onReady)
        {
            if (string.IsNullOrEmpty(url) || !url.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
            {
                onReady(null);
                return;
            }

            if (entries.TryGetValue(url, out Entry entry))
            {
                entry.refs++;
                lru.Remove(entry.node);
                lru.AddLast(entry.node);
                onReady(entry.texture);
                return;
            }

            if (failedAt.TryGetValue(url, out float at))
            {
                if (Time.realtimeSinceStartup - at < retryFailedAfter)
                {
                    onReady(null);
                    return;
                }
                failedAt.Remove(url);
            }

            if (waiters.TryGetValue(url, out List<Action<Texture2D>> list))
            {
                list.Add(onReady);
                return;
            }

            waiters[url] = new List<Action<Texture2D>> { onReady };
            downloadQueue.Enqueue(url);
            Pump();
        }

        public void Release(string url)
        {
            if (url != null && entries.TryGetValue(url, out Entry entry) && entry.refs > 0)
            {
                entry.refs--;
            }
        }

        private void Pump()
        {
            while (running < maxConcurrentDownloads && downloadQueue.Count > 0)
            {
                running++;
                StartCoroutine(Download(downloadQueue.Dequeue()));
            }
        }

        private IEnumerator Download(string url)
        {
            Texture2D texture = null;
            using (UnityWebRequest request = UnityWebRequestTexture.GetTexture(url, true))
            {
                request.timeout = timeoutSeconds;
                yield return request.SendWebRequest();
                if (request.result == UnityWebRequest.Result.Success)
                {
                    texture = DownloadHandlerTexture.GetContent(request);
                }
            }

            running--;
            List<Action<Texture2D>> list = waiters[url];
            waiters.Remove(url);

            if (texture == null)
            {
                if (failedAt.Count >= MaxFailedEntries) failedAt.Clear();
                failedAt[url] = Time.realtimeSinceStartup;
            }
            else
            {
                texture.wrapMode = TextureWrapMode.Clamp;
                var entry = new Entry { texture = texture, refs = list.Count };
                entry.node = lru.AddLast(url);
                entries[url] = entry;
                Evict();
            }

            foreach (Action<Texture2D> callback in list)
            {
                callback(texture);
            }

            Pump();
        }

        private void Evict()
        {
            LinkedListNode<string> node = lru.First;
            while (entries.Count > maxEntries && node != null)
            {
                LinkedListNode<string> next = node.Next;
                Entry entry = entries[node.Value];
                if (entry.refs == 0)
                {
                    entries.Remove(node.Value);
                    lru.Remove(node);
                    Destroy(entry.texture);
                }
                node = next;
            }
        }

        private void OnDestroy()
        {
            foreach (Entry entry in entries.Values)
            {
                Destroy(entry.texture);
            }
            entries.Clear();
            lru.Clear();
        }
    }
}
