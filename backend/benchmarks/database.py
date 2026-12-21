"""Time only SELECT 1 using the application's existing database pool settings."""
import asyncio
from time import perf_counter

from sqlalchemy import text

from app.core.config import Settings
from app.db.session import create_engine_and_sessionmaker


async def main():
    engine, _ = create_engine_and_sessionmaker(Settings(offline_demo_mode=True))
    try:
        for trial in range(4):
            start = perf_counter()
            async with engine.connect() as conn:
                checkout = perf_counter()
                await conn.execute(text("SELECT 1"))
                executed = perf_counter()
            print(f"trial={trial} checkout_ms={(checkout-start)*1000:.1f} "
                  f"query_ms={(executed-checkout)*1000:.1f} "
                  f"release_ms={(perf_counter()-executed)*1000:.1f}")
    except Exception as error:  # noqa: BLE001 - avoid reporting connection details
        raise SystemExit(type(error).__name__) from None
    finally:
        await engine.dispose()


if __name__ == "__main__":
    asyncio.run(main())
