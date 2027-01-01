def post_fork(server, worker):
    try:
        from gunicorn.workers.gthread import ThreadWorker
    except ImportError:
        return

    _orig_handle_exit = ThreadWorker.handle_exit

    def _patched_handle_exit(self, sig, frame):
        try:
            import app
            app._sse_shutdown = True
        except Exception:
            pass
        return _orig_handle_exit(self, sig, frame)

    ThreadWorker.handle_exit = _patched_handle_exit

def worker_exit(server, worker):
    try:
        import app
        app._sse_shutdown = True
    except Exception:
        pass
