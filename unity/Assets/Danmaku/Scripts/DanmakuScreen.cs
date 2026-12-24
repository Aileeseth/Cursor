using System.Collections.Generic;
using UnityEngine;

namespace Danmaku
{
    /// <summary>
    /// 挂在 Canvas 下一个铺满屏幕的 RectTransform 上，把收到的弹幕分行从右向左滚动显示。
    /// 弹幕对象用对象池复用；来不及显示的弹幕排队，超过上限时丢最旧的。
    /// </summary>
    [RequireComponent(typeof(RectTransform))]
    public class DanmakuScreen : MonoBehaviour
    {
        [SerializeField] private DanmakuClient client;
        [SerializeField] private AvatarCache avatarCache;

        [Tooltip("可选。留空时用代码创建默认样式的弹幕。")]
        [SerializeField] private DanmakuItemView itemPrefab;

        [Tooltip("默认样式使用的字体。留空时用 Unity 内置字体。")]
        [SerializeField] private Font font;

        [Tooltip("没有头像或下载失败时显示的图片，可留空")]
        [SerializeField] private Texture defaultAvatar;

        [Tooltip("滚动速度，单位是 Canvas 像素/秒")]
        [SerializeField] private float speed = 220f;

        [SerializeField] private float itemHeight = 68f;
        [SerializeField] private float laneSpacing = 20f;
        [SerializeField] private float verticalMargin = 40f;

        [Tooltip("同一行前后两条弹幕之间的最小间距")]
        [SerializeField] private float minGap = 60f;

        [SerializeField] private int maxPending = 200;
        [SerializeField] private int maxSpawnPerFrame = 4;

        private readonly Queue<DanmakuItem> pending = new Queue<DanmakuItem>();
        private readonly List<DanmakuItemView> active = new List<DanmakuItemView>();
        private readonly Stack<DanmakuItemView> pool = new Stack<DanmakuItemView>();
        private float[] laneFreeAt = new float[0];
        private RectTransform area;

        private void Awake()
        {
            area = (RectTransform)transform;

            if (client == null) client = GetComponentInParent<DanmakuClient>();
            if (avatarCache == null) avatarCache = GetComponent<AvatarCache>();
            if (avatarCache == null) avatarCache = gameObject.AddComponent<AvatarCache>();

            if (font == null && itemPrefab == null)
            {
#if UNITY_2022_2_OR_NEWER
                font = Resources.GetBuiltinResource<Font>("LegacyRuntime.ttf");
#else
                font = Resources.GetBuiltinResource<Font>("Arial.ttf");
#endif
            }
        }

        private void OnEnable()
        {
            if (client == null)
            {
                Debug.LogError("[Danmaku] DanmakuScreen 没有指定 DanmakuClient", this);
                return;
            }
            client.DanmakuReceived += Enqueue;
        }

        private void OnDisable()
        {
            if (client != null) client.DanmakuReceived -= Enqueue;
        }

        private void OnValidate()
        {
            speed = Mathf.Max(1f, speed);
            itemHeight = Mathf.Max(16f, itemHeight);
            maxPending = Mathf.Max(1, maxPending);
            maxSpawnPerFrame = Mathf.Max(1, maxSpawnPerFrame);
        }

        public void Enqueue(DanmakuItem item)
        {
            pending.Enqueue(item);
            while (pending.Count > maxPending) pending.Dequeue();
        }

        private void Update()
        {
            float now = Time.time;
            float areaWidth = area.rect.width;

            EnsureLanes();

            int spawned = 0;
            for (int lane = 0; lane < laneFreeAt.Length && pending.Count > 0 && spawned < maxSpawnPerFrame; lane++)
            {
                if (laneFreeAt[lane] > now) continue;
                Spawn(pending.Dequeue(), lane, areaWidth, now);
                spawned++;
            }

            float dx = speed * Time.deltaTime;
            for (int i = active.Count - 1; i >= 0; i--)
            {
                DanmakuItemView view = active[i];
                Vector2 position = view.Rect.anchoredPosition;
                position.x -= dx;

                if (position.x + view.Width < 0f)
                {
                    Recycle(i);
                }
                else
                {
                    view.Rect.anchoredPosition = position;
                }
            }
        }

        private void EnsureLanes()
        {
            float usable = area.rect.height - verticalMargin * 2f + laneSpacing;
            int count = Mathf.Max(1, Mathf.FloorToInt(usable / (itemHeight + laneSpacing)));
            if (count != laneFreeAt.Length) System.Array.Resize(ref laneFreeAt, count);
        }

        private void Spawn(DanmakuItem item, int lane, float areaWidth, float now)
        {
            DanmakuItemView view = pool.Count > 0 ? pool.Pop() : CreateView();
            view.gameObject.SetActive(true);

            RectTransform rect = view.Rect;
            var topLeft = new Vector2(0f, 1f);
            rect.anchorMin = topLeft;
            rect.anchorMax = topLeft;
            rect.pivot = topLeft;
            rect.SetSizeWithCurrentAnchors(RectTransform.Axis.Vertical, itemHeight);

            view.Show(item, avatarCache, defaultAvatar);

            rect.anchoredPosition = new Vector2(areaWidth, -(verticalMargin + lane * (itemHeight + laneSpacing)));
            active.Add(view);

            // 所有弹幕速度相同，只要等这一条的尾部完全进屏并留出间距，后一条就不会追上它。
            laneFreeAt[lane] = now + (view.Width + minGap) / speed;
        }

        private DanmakuItemView CreateView()
        {
            if (itemPrefab != null) return Instantiate(itemPrefab, area);
            return DanmakuItemView.CreateDefault(area, font, itemHeight);
        }

        private void Recycle(int index)
        {
            DanmakuItemView view = active[index];
            int last = active.Count - 1;
            active[index] = active[last];
            active.RemoveAt(last);

            view.Clear();
            view.gameObject.SetActive(false);
            pool.Push(view);
        }

        [ContextMenu("发一条测试弹幕")]
        private void EnqueueTestItem()
        {
            Enqueue(new DanmakuItem
            {
                id = System.Guid.NewGuid().ToString(),
                nickname = "测试用户",
                text = "这是一条测试弹幕",
                avatar = "",
            });
        }
    }
}
