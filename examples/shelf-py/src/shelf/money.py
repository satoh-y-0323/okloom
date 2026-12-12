"""金額の表示。金額は円の整数で持つ（小数は使わない）。"""


def format_yen(amount: int, lang: str) -> str:
    """3 桁ごとにカンマを入れる。日本語は「1,200円」、英語は「¥1,200」"""
    text = f"{amount:,}"
    return f"¥{text}" if lang == "en" else f"{text}円"
