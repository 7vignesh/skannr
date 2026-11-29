import os
from typing import List


@decorator
def top(a, b):
    """doc"""
    return a + b


class Foo(Base):
    x = 1

    def __init__(self):
        self.y = 2

    @staticmethod
    @other
    def bar(z):
        return z

    async def baz(self):
        pass

    class Inner:
        def deep(self):
            return 1


async def fetch(url: str) -> List[str]:
    return []
