using UnityEngine;
using UnityEngine.UI;

namespace Danmaku
{
    /// <summary>
    /// 一条弹幕：头像 + 昵称 + 内容。子节点的位置由脚本按文字宽度排布，
    /// 自定义预制体时只需要调整字体、颜色和背景，不要给它加自动布局组件。
    /// </summary>
    public class DanmakuItemView : MonoBehaviour
    {
        public RawImage avatarImage;
        public Text nicknameText;
        public Text contentText;

        public float padding = 8f;
        public float spacing = 12f;
        public float avatarSize = 52f;
        public Color avatarPlaceholderColor = new Color(0.36f, 0.29f, 0.6f, 1f);

        public float Width { get; private set; }

        public RectTransform Rect
        {
            get
            {
                if (rect == null) rect = (RectTransform)transform;
                return rect;
            }
        }

        private RectTransform rect;
        private AvatarCache avatars;
        private string heldAvatarUrl;
        private int version;

        public void Show(DanmakuItem item, AvatarCache avatarCache, Texture fallbackAvatar)
        {
            Clear();
            int current = version;

            // 昵称和弹幕都是用户输入，关掉富文本，防止用 <size> <color> 之类的标签破坏大屏。
            nicknameText.supportRichText = false;
            contentText.supportRichText = false;
            nicknameText.text = item.nickname ?? "";
            contentText.text = item.text ?? "";
            SetAvatar(fallbackAvatar);
            Layout();

            if (avatarCache == null) return;

            string url = item.avatar;
            avatars = avatarCache;
            avatarCache.Acquire(url, texture =>
            {
                if (texture == null) return;
                // 下载完成时这个对象可能已经被回收去显示别的弹幕，或者已经销毁。
                if (this == null || current != version)
                {
                    avatarCache.Release(url);
                    return;
                }
                heldAvatarUrl = url;
                SetAvatar(texture);
            });
        }

        public void Clear()
        {
            version++;
            if (heldAvatarUrl != null)
            {
                if (avatars != null) avatars.Release(heldAvatarUrl);
                heldAvatarUrl = null;
            }
            if (avatarImage != null) avatarImage.texture = null;
        }

        private void OnDestroy()
        {
            Clear();
        }

        private void SetAvatar(Texture texture)
        {
            avatarImage.texture = texture;
            avatarImage.color = texture == null ? avatarPlaceholderColor : Color.white;
        }

        private void Layout()
        {
            float height = Rect.rect.height;
            float x = padding;

            Place(avatarImage.rectTransform, x, avatarSize, avatarSize);
            x += avatarSize + spacing;

            float nicknameWidth = Mathf.Ceil(nicknameText.preferredWidth);
            Place(nicknameText.rectTransform, x, nicknameWidth, height);
            x += nicknameWidth + spacing;

            float contentWidth = Mathf.Ceil(contentText.preferredWidth);
            Place(contentText.rectTransform, x, contentWidth, height);
            x += contentWidth + padding * 2f;

            Width = x;
            Rect.SetSizeWithCurrentAnchors(RectTransform.Axis.Horizontal, Width);
        }

        private static void Place(RectTransform target, float x, float width, float height)
        {
            var leftMiddle = new Vector2(0f, 0.5f);
            target.anchorMin = leftMiddle;
            target.anchorMax = leftMiddle;
            target.pivot = leftMiddle;
            target.anchoredPosition = new Vector2(x, 0f);
            target.sizeDelta = new Vector2(width, height);
        }

        /// <summary>没有指定预制体时，用代码搭一个默认样式的弹幕。</summary>
        public static DanmakuItemView CreateDefault(Transform parent, Font font, float height)
        {
            var root = new GameObject("DanmakuItem", typeof(RectTransform), typeof(Image), typeof(DanmakuItemView));
            root.transform.SetParent(parent, false);

            var background = root.GetComponent<Image>();
            background.color = new Color(1f, 1f, 1f, 0.14f);
            background.raycastTarget = false;

            var view = root.GetComponent<DanmakuItemView>();
            view.avatarSize = Mathf.Max(8f, height - view.padding * 2f);

            var avatar = new GameObject("Avatar", typeof(RectTransform), typeof(RawImage));
            avatar.transform.SetParent(root.transform, false);
            view.avatarImage = avatar.GetComponent<RawImage>();
            view.avatarImage.raycastTarget = false;

            view.nicknameText = CreateText(root.transform, "Nickname", font,
                Mathf.RoundToInt(height * 0.34f), new Color(1f, 0.84f, 0.42f, 1f), FontStyle.Normal);
            view.contentText = CreateText(root.transform, "Text", font,
                Mathf.RoundToInt(height * 0.44f), Color.white, FontStyle.Bold);

            return view;
        }

        private static Text CreateText(Transform parent, string name, Font font, int fontSize, Color color, FontStyle style)
        {
            var go = new GameObject(name, typeof(RectTransform), typeof(Text));
            go.transform.SetParent(parent, false);

            var text = go.GetComponent<Text>();
            text.font = font;
            text.fontSize = fontSize;
            text.fontStyle = style;
            text.color = color;
            text.alignment = TextAnchor.MiddleLeft;
            text.horizontalOverflow = HorizontalWrapMode.Overflow;
            text.verticalOverflow = VerticalWrapMode.Overflow;
            text.supportRichText = false;
            text.raycastTarget = false;
            return text;
        }
    }
}
