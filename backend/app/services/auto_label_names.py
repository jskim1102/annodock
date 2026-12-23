"""Resolve auto-label tags to preset classes or English detection prompts."""

import re


_ALIASES = {
    "사람": "person", "인물": "person", "보행자": "person", "peron": "person",
    "자전거": "bicycle", "자동차": "car", "승용차": "car", "차": "car",
    "오토바이": "motorcycle", "모터사이클": "motorcycle", "비행기": "airplane", "항공기": "airplane",
    "버스": "bus", "기차": "train", "열차": "train", "트럭": "truck", "화물차": "truck",
    "배": "boat", "보트": "boat", "선박": "boat", "신호등": "traffic light",
    "소화전": "fire hydrant", "정지표지판": "stop sign", "정지표지": "stop sign",
    "주차미터기": "parking meter", "주차미터": "parking meter", "주차요금기": "parking meter", "벤치": "bench",
    "새": "bird", "고양이": "cat", "개": "dog", "강아지": "dog", "말": "horse",
    "양": "sheep", "소": "cow", "코끼리": "elephant", "곰": "bear",
    "얼룩말": "zebra", "기린": "giraffe", "배낭": "backpack", "백팩": "backpack",
    "우산": "umbrella", "핸드백": "handbag", "넥타이": "tie", "여행가방": "suitcase",
    "캐리어": "suitcase", "프리스비": "frisbee", "원반": "frisbee", "스키": "skis",
    "스노보드": "snowboard", "스노우보드": "snowboard", "공": "sports ball", "스포츠공": "sports ball",
    "연": "kite", "야구방망이": "baseball bat", "야구배트": "baseball bat",
    "야구글러브": "baseball glove", "스케이트보드": "skateboard", "서핑보드": "surfboard",
    "테니스라켓": "tennis racket", "병": "bottle", "와인잔": "wine glass", "컵": "cup",
    "포크": "fork", "칼": "knife", "나이프": "knife", "숟가락": "spoon", "스푼": "spoon",
    "그릇": "bowl", "바나나": "banana", "사과": "apple", "샌드위치": "sandwich",
    "오렌지": "orange", "브로콜리": "broccoli", "당근": "carrot", "핫도그": "hot dog",
    "피자": "pizza", "도넛": "donut", "케이크": "cake", "의자": "chair",
    "소파": "couch", "화분": "potted plant", "침대": "bed", "식탁": "dining table",
    "변기": "toilet", "티비": "tv", "텔레비전": "tv", "노트북": "laptop", "마우스": "mouse",
    "리모컨": "remote", "키보드": "keyboard", "휴대폰": "cell phone", "핸드폰": "cell phone",
    "휴대전화": "cell phone", "스마트폰": "cell phone", "전자레인지": "microwave",
    "오븐": "oven", "토스터": "toaster", "싱크대": "sink", "냉장고": "refrigerator",
    "책": "book", "시계": "clock", "꽃병": "vase", "가위": "scissors",
    "곰인형": "teddy bear", "테디베어": "teddy bear", "헤어드라이어": "hair drier",
    "드라이기": "hair drier", "헤어드라이기": "hair drier", "hair dryer": "hair drier", "칫솔": "toothbrush",
    "지게차": "forklift", "안전모": "hard hat", "소화기": "fire extinguisher",
    "팔레트": "pallet", "파레트": "pallet", "팔렛트": "pallet", "파렛트": "pallet",
    "안전조끼": "safety vest", "안전화": "safety shoes", "보안경": "safety goggles",
    "장갑": "gloves", "헬멧": "helmet", "작업자": "worker", "마스크": "mask",
    "상자": "box", "박스": "box", "컨테이너": "container", "크레인": "crane",
    "굴착기": "excavator", "굴삭기": "excavator", "포클레인": "excavator",
    "라바콘": "traffic cone", "안전콘": "traffic cone", "연기": "smoke", "화재": "fire",
}


def english_name(name: str) -> str:
    """Keep unknown catalog labels comparable without treating them as prompts."""
    normalized = " ".join(name.lower().split())
    key = normalized if normalized.isascii() else normalized.replace(" ", "")
    return _ALIASES.get(key, normalized)


def resolve_classes(names: list[str], base: list[str]) -> list[dict]:
    if not names:
        raise ValueError("탐지할 클래스를 하나 이상 입력해 주세요.")
    presets = {name: i for i, name in enumerate(base)}
    selected = {}
    next_id = len(base)
    for raw in names:
        if not raw.isprintable():
            raise ValueError("클래스 이름에 줄바꿈이나 제어 문자를 쓸 수 없습니다.")
        name = english_name(raw)
        if not 1 <= len(name) <= 64:
            raise ValueError("클래스 이름은 1~64자로 입력해 주세요.")
        if re.search("[가-힣ㄱ-ㅎㅏ-ㅣ]", name):
            raise ValueError(f"‘{name}’에 해당하는 영어 이름을 입력해 주세요.")
        if not re.fullmatch(r"[a-z0-9]+(?:[ _-][a-z0-9]+)*", name) or not re.search("[a-z]", name):
            raise ValueError("영문 이름에 숫자, 공백, 하이픈, 밑줄만 함께 쓸 수 있습니다.")
        if name in selected:
            continue
        if name in presets:
            selected[name] = {"class_id": presets[name], "name": name}
        else:
            selected[name] = {"class_id": next_id, "name": name, "prompt": name}
            next_id += 1
    return list(selected.values())
