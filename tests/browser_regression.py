"""Run explicitly with Python Playwright (Chromium) and ReportLab. Loopback only."""
import io
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
import time
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from playwright.sync_api import sync_playwright, expect
from reportlab.pdfgen import canvas

APP = Path(__file__).resolve().parents[1]


def pdf(title="Synthetic Methods", pages=12):
    output = io.BytesIO()
    doc = canvas.Canvas(output, pagesize=(610, 790), invariant=1)
    doc.setTitle(title)
    for number in range(1, pages + 1):
        doc.drawString(40, 740, title)
        for x in (40, 320):
            for row in range(16):
                doc.drawString(x, 670-row*30, f"Unique{number} line {row} in column {x}.")
        doc.showPage()
    doc.save()
    return output.getvalue()


class Browser(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.tmp.cleanup)
        cls.pw = sync_playwright().start()
        cls.addClassCleanup(cls.pw.stop)
        env = {'PATH': os.environ['PATH'], 'HOME': cls.tmp.name, 'TMPDIR': cls.tmp.name}
        cls.browser = cls.pw.chromium.launch(env=env, args=[
            '--no-proxy-server', '--disable-background-networking',
            '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'])
        cls.addClassCleanup(cls.browser.close)

    def setUp(self):
        self.data = Path(self.tmp.name) / self._testMethodName
        self.source = []
        responses = self.source

        class Upstream(BaseHTTPRequestHandler):
            def log_message(self,*args):
                pass

            def do_GET(self):
                if not responses:
                    self.send_error(404)
                    return
                body, extra = responses.pop(0)
                self.send_response(200)
                self.send_header('Content-Length', str(len(body) + extra))
                self.end_headers()
                self.wfile.write(body)

        server = ThreadingHTTPServer(('127.0.0.1', 0), Upstream)
        Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        proc = subprocess.Popen([sys.executable, 'serve.py', '0'], cwd=APP,
                                env={'PAPER_READING_DATA_DIR': str(self.data),
                                     'PAPER_READING_ARXIV_PDF_BASE': f'http://127.0.0.1:{server.server_port}/pdf'},
                                stdout=subprocess.PIPE, text=True)
        self.addCleanup(proc.stdout.close)
        self.addCleanup(proc.wait, 5)
        self.addCleanup(proc.terminate)
        self.base = 'http://127.0.0.1:' + proc.stdout.readline().strip().split(':')[-1]
        self.page = self.tab()

    def tab(self, ctx=None):
        if ctx is None:
            ctx = self.browser.new_context(viewport={'width': 1440, 'height': 900})
            self.addCleanup(ctx.close)
        p = ctx.new_page()
        p.set_default_timeout(5000)
        p.goto(self.base)
        self.boot(p)
        return p

    def boot(self, p):
        p.wait_for_selector('#view > *')
        p.evaluate("async()=>{window.st=(await import('/src/state/store.js')).store}")

    def disk(self):
        return json.loads((self.data/'state.json').read_text())

    def seed(self, p):
        p.evaluate("""async()=>{
            const {newPaper,newNote}=await import('/src/state/schema.js')
            st.state.papers=[newPaper({id:'p',title:'Synthetic',hasPdf:true})]
            st.state.notes=[newNote({paperId:'p',id:'n',text:'old'})]
            const db=await import('/src/state/db.js')
            await db.dbPut('p', new Blob(['synthetic']))
            await db.dbPutTranslation('p',{map:{a:'test'}})
            await db.dbPutText('p',{pages:['test']})
            st.save();await st.flush()
        }""")

    def test_rapid(self):
        p = self.page
        self.seed(p)
        for delay in (50, 200):
            for navigate in (False, True):
                tag = f'{delay}-{navigate}'
                p.evaluate("""tag=>{
                    st.state.settings.theme=st.state.settings.theme==='dark'?'warm':'dark'
                    st.state.settings.pdfNight=!st.state.settings.pdfNight
                    st.state.papers[0].abstract='z'.repeat(85000)
                    st.state.notes.push({...st.state.notes[0],id:tag,text:tag})
                    st.save()
                }""", tag)
                before = p.evaluate('[st.state.settings.theme,st.state.settings.pdfNight]')
                p.wait_for_timeout(delay)
                if navigate:
                    p.goto('about:blank')
                    p.goto(self.base)
                else:
                    p.reload()
                self.boot(p)
                p.evaluate('st.flush()')
                state = self.disk()
                print(tag, state['settings']['theme'], state['settings'].get('pdfNight'),
                      [x['text'] for x in state['notes']], flush=True)
                self.assertEqual(before, [state['settings']['theme'], state['settings'].get('pdfNight')])
                self.assertEqual(state['notes'][-1]['text'], tag)
                self.assertEqual(state['notes'][0]['text'], 'old')
                self.assertEqual(p.evaluate('st.state.notes.at(-1).text'), tag)
                self.assertGreater((self.data/'state.json').stat().st_size, 64000)

    def test_offline_and_rejection(self):
        p = self.page
        self.seed(p)
        p.context.set_offline(True)
        p.evaluate("""async()=>{st.state.notes[0].text='offline';st.save();await st.flush()}""")
        self.assertEqual(p.evaluate("st.syncStatus"), 'error')
        p.context.set_offline(False)
        p.wait_for_function("st.syncStatus==='synced'")
        self.assertEqual(self.disk()['notes'][0]['text'], 'offline')
        route = self.base+'api/storage/state'
        p.route(route,lambda r:r.fulfill(status=503,body='{}') if r.request.method=='PUT' else r.continue_())
        p.evaluate("""async()=>{st.state.notes[0].text='rejected';st.save();await st.flush()}""")
        self.assertEqual(p.evaluate("st.syncStatus"), 'error')
        self.assertEqual(self.disk()['notes'][0]['text'], 'offline')
        p.unroute(route)
        p.reload()
        self.boot(p)
        self.assertEqual(self.disk()['notes'][0]['text'], 'rejected')

    def test_static_reconnect(self):
        p=self.page
        self.seed(p)
        route=self.base+'api/storage/status'
        p.route(route,lambda r:r.fulfill(status=404))
        p.reload()
        self.boot(p)
        self.assertEqual(p.evaluate("st.storageMode"),'indexeddb')
        p.evaluate("""async()=>{st.state.notes[0].text='static';st.save();await st.flush()}""")
        p.unroute(route)
        p.reload()
        self.boot(p)
        self.assertEqual(self.disk()['notes'][0]['text'],'static')
        self.assertEqual(p.evaluate("st.storageMode"),'dropbox-local')
        def slow_status(r):
            time.sleep(1.45)
            r.continue_()
        p.route(route,slow_status,times=1)
        p.reload()
        self.boot(p)
        p.evaluate("""async()=>{st.state.notes[0].text='slow start';st.save();await st.flush()}""")
        p.wait_for_function("st.storageMode==='dropbox-local'")
        self.assertEqual(self.disk()['notes'][0]['text'],'slow start')

    def test_focus_and_newer_state(self):
        a=self.page
        self.seed(a)
        b=self.tab(a.context)
        await_change="""async v=>{
            st.state.settings.research=v
            st.save()
            await st.flush()
        }"""
        a.evaluate(await_change, 'first')
        b.evaluate("window.dispatchEvent(new Event('focus'))")
        b.wait_for_function("st.state.settings.research==='first'")
        b.evaluate(await_change,'second')
        a.evaluate("window.dispatchEvent(new Event('focus'))")
        a.wait_for_function("st.state.settings.research==='second'")
        a.context.set_offline(True)
        a.evaluate(await_change,'offline')
        other=self.tab()
        other.evaluate(await_change,'concurrent')
        a.context.set_offline(False)
        a.wait_for_function("st.syncStatus==='synced'")
        self.assertEqual(self.disk()['settings']['research'],'offline')
        self.assertTrue(any(c.get('directory')=='concurrent' for c in self.disk()['syncConflicts']))
        a.reload()
        self.boot(a)
        self.assertEqual(a.evaluate("st.state.settings.research"),'offline')

    def test_tabs(self):
        a = self.page
        self.seed(a)
        b = self.tab(a.context)
        for i, p in enumerate([a, b, a, b, a, b]):
            p.evaluate("""async i=>{
                st.state.notes[0].text='edit'+i
                st.state.notes.push({...st.state.notes[0],id:'extra'+i,text:'extra'+i})
                st.save();await st.flush()
            }""", i)
            self.assertEqual(p.evaluate('st.syncStatus'), 'synced')
            self.assertLessEqual(p.locator('#toasts .error').count(), 1)
        a.reload()
        self.boot(a)
        texts = [v['text'] for v in self.disk()['notes']]
        self.assertTrue({'extra'+str(i) for i in range(6)} <= set(texts))
        self.assertIn('edit0', texts)
        self.assertIn('edit1', texts)

    def test_no_resurrection(self):
        p=self.page
        await_seed="""async old=>{
            const db=await import('/src/state/db.js')
            localStorage.setItem('paper-reading-v2',JSON.stringify(old))
            localStorage.removeItem('paper-reading-meta-v2')
            await db.dbPutAppState(old)
        }"""
        old=p.evaluate("""async()=>{
            const {emptyState,newPaper}=await import('/src/state/schema.js')
            const s=emptyState()
            s.papers.push(newPaper({id:'p',title:'Old'}))
            return s
        }""")
        p.evaluate(await_seed,old)
        p.reload()
        self.boot(p)
        self.assertTrue(self.delete(p))
        p.evaluate(await_seed,old)
        p.reload()
        self.boot(p)
        self.assertFalse(any(x['title']=='Old' for x in self.disk()['papers']))

    def test_static_two_reloads(self):
        p=self.page
        route=self.base+'api/storage/status'
        p.route(route,lambda r:r.fulfill(status=404))
        p.reload()
        self.boot(p)
        self.seed(p)
        p.reload()
        self.boot(p)
        p.evaluate("""async()=>{st.state.notes[0].text='second';st.save();await st.flush()}""")
        p.unroute(route)
        p.reload()
        self.boot(p)
        self.assertEqual(len(self.disk()['papers']),1)
        self.assertEqual(self.disk()['notes'][0]['text'],'second')

    def first_library(self, p, name='incoming'):
        """Seed one independent, unlinked library, including all four IDB buckets."""
        content = pdf(name, 3)
        p.evaluate("""async ({name,bytes})=>{
            const db=await import('/src/state/db.js')
            const {emptyState,newPaper,newNote,newReview,newEvent}=await import('/src/state/schema.js')
            db.setDbStorageMode('indexeddb')
            const s=emptyState()
            s.papers.push(newPaper({id:'p',title:name,hasPdf:true}))
            s.notes.push(newNote({id:'n',paperId:'p',type:'comment',text:name,quote:'previous',
                anchor:{kind:'pdf',page:1,rects:[{x:.1,y:.1,w:.15,h:.02}]}}))
            s.events.push(newEvent({id:'e',paperId:'p',response:name}))
            s.reviews.p=newReview('p')
            s.reviews.p.human.summary=name
            await db.dbPut('p',new Blob([new Uint8Array(bytes)],{type:'application/pdf'}))
            await db.dbPutText('p',{pages:[name]})
            await db.dbPutTranslation('p',{map:{a:name}})
            await db.dbPutThumb('e',new Blob(['thumb-'+name]))
            localStorage.removeItem('paper-reading-meta-v2')
            localStorage.setItem('paper-reading-v2', JSON.stringify(s))
            await db.dbPutAppState(s)
        }""", {'bytes': list(content), 'name': name})
        return content

    def first_edit(self, p):
        p.evaluate("""async()=>{
            const {newNote}=await import('/src/state/schema.js')
            st.state.notes.push(newNote({id:'highlight',paperId:'p',type:'highlight',quote:'added',
                color:'blue',anchor:{kind:'pdf',page:1,rects:[{x:.1,y:.2,w:.15,h:.02}]}}))
            st.state.settings.theme='dark'
            st.state.settings.pdfNight=true
            st.save()
            await st.flush()
        }""")

    def first_mouse_edit(self, p):
        p.evaluate("location.hash='#/read/p'")
        line = 'Unique1 line 0 in column 40.'
        span = p.locator('.pdf-page[data-page="1"] .textLayer span').filter(has_text=line)
        expect(span).to_be_visible()
        span.scroll_into_view_if_needed()
        box = span.bounding_box()
        y = box['y'] + box['height'] / 2
        p.mouse.move(box['x'] + 1, y)
        p.mouse.down()
        p.mouse.move(box['x'] + box['width'] - 1, y, steps=12)
        p.mouse.up()
        expect(p.locator('#selToolbar')).to_be_visible()
        self.assertEqual(p.evaluate('getSelection().toString().trim()'), line)
        p.locator('#highlightColors [data-color=blue]').click()
        expect(p.locator('.pdf-hl.hl-blue')).to_have_count(1)
        p.locator('#nightBtn').click()
        p.evaluate("async()=>{st.state.settings.theme='dark';st.save();await st.flush()}")
        return line

    def check_first_library(self, p, content, expected=1, quote='added'):
        p.wait_for_function("st._remoteReady && !st._connecting && st.syncStatus==='synced'", timeout=10000)
        state = self.disk()
        files = self.data/'files'
        print(self._testMethodName, 'disk papers', len(state['papers']), 'notes', len(state['notes']),
              'PDF per paper', [(files/'pdf'/x['id']).exists() for x in state['papers']], flush=True)
        self.assertEqual(len(state['papers']), expected)
        self.assertEqual(len(state['notes']), expected + 1)
        self.assertEqual(len([e for e in state['events'] if e['response'] in content]), expected)
        if quote != 'added':
            self.assertTrue(any(e['action']=='highlight' and e['quote']==quote for e in state['events']))
        self.assertEqual(len(state['reviews']), expected)
        self.assertEqual(state['settings']['theme'], 'dark')
        self.assertTrue(state['settings']['pdfNight'])
        for paper in state['papers']:
            key, name = paper['id'], paper['title']
            self.assertEqual((files/'pdf'/key).read_bytes(), content[name])
            self.assertEqual(json.loads((files/'texts'/key).read_text())['pages'], [name])
            self.assertEqual(json.loads((files/'translations'/key).read_text())['map']['a'], name)
            event, = [e for e in state['events'] if e['paperId']==key and e['response']==name]
            self.assertEqual((files/'thumbs'/event['id']).read_text(), 'thumb-'+name)
            self.assertEqual(state['reviews'][key]['human']['summary'], name)
            notes = [n for n in state['notes'] if n['paperId']==key]
            self.assertEqual([n['text'] for n in notes if n['type']=='comment'], [name])
            if name == 'incoming':
                self.assertIn(quote, [n['quote'] for n in notes])
                incoming = key

        for client in (p, self.tab()):
            client.evaluate("location.hash='#/library'")
            expect(client.locator('#view [data-open]')).to_have_count(expected)
            client.locator(f'#view [data-open="{incoming}"]').click()
            expect(client.locator('#pageTotal')).to_have_text('3')
            expect(client.locator('.pdf-page[data-page="1"] canvas')).to_be_visible()
            expect(client.locator('.pdf-hl.comment')).to_have_count(1)
            expect(client.locator('.pdf-hl.hl-blue')).to_have_count(1)
            expect(client.locator('#nightBtn')).to_have_attribute('aria-pressed','true')
            client.evaluate("st.flush()")
        self.assertEqual(len(self.disk()['papers']), expected)

    def first_fault(self, fault, recovery, existing=False):
        p = self.page
        content = {}
        if existing:
            content['other'] = self.first_library(p, 'other')
            p.reload()
            self.boot(p)
            p = self.tab()
        content['incoming'] = self.first_library(p)

        def fail(route):
            if route.request.method == 'GET':
                route.continue_()
            elif fault == 'lost':
                self.assertEqual(route.fetch().status, 200)
                route.abort()
            else:
                route.fulfill(status=503, json={})

        url = self.base+'api/storage/state'
        p.route(url, fail)
        p.reload()
        self.boot(p)
        self.assertEqual(p.evaluate('st.syncStatus'), 'error')
        self.assertEqual((self.data/'state.json').exists(), existing or fault=='lost')
        if existing:
            # Until the remapped state is confirmed, the reader still uses the
            # original ID. It must resolve to this browser's own document.
            local = p.evaluate("""async()=>{
                const db=await import('/src/state/db.js')
                return [...new Uint8Array(await (await db.dbGet('p')).arrayBuffer())]
            }""")
            self.assertEqual(bytes(local), content['incoming'])
        quote = 'added'
        if recovery == 'reload-first':
            p.unroute(url)
            p.reload()
            self.boot(p)
            self.first_edit(p)
        else:
            if recovery == 'mouse':
                quote = self.first_mouse_edit(p)
            else:
                self.first_edit(p)
            p.unroute(url)
            if recovery == 'reload':
                p.reload()
                self.boot(p)
        self.check_first_library(p, content, len(content), quote)

    def test_first_rejected_mouse_highlight(self):
        self.first_fault(503, 'mouse')

    def test_first_rejected_retry(self):
        self.first_fault(503, 'automatic')

    def test_first_rejected_reload(self):
        self.first_fault(503, 'reload')

    def test_first_lost_retry(self):
        self.first_fault('lost', 'automatic')

    def test_first_lost_reload(self):
        self.first_fault('lost', 'reload')

    def test_first_lost_reload_before_edit(self):
        self.first_fault('lost', 'reload-first')

    def test_first_lost_independent_collision(self):
        self.first_fault('lost', 'reload', existing=True)

    def test_first_rejected_independent_collision(self):
        self.first_fault(503, 'reload', existing=True)

    def test_first_interrupted_answer(self):
        p = self.page
        content = self.first_library(p)
        status = self.base+'api/storage/status'
        ctx = p.context
        ctx.route(status, lambda r:r.fulfill(status=404))
        p.reload()
        self.boot(p)
        p.evaluate("""async()=>{
            st.state.events[0].status='streaming'
            st.save()
            await st.flush()
        }""")
        p.close()
        p = self.tab(ctx)
        self.assertEqual(p.evaluate("st.state.events[0].status"), 'error')
        self.first_edit(p)
        ctx.unroute(status)
        p.reload()
        self.boot(p)
        self.check_first_library(p, {'incoming':content})
        self.assertEqual(self.disk()['events'][0]['status'], 'error')

    def test_first_edit_during_upload(self):
        p = self.page
        content = self.first_library(p)
        status = self.base+'api/storage/status'
        p.route(status, lambda r:r.fulfill(status=404))
        p.reload()
        self.boot(p)
        p.evaluate("async()=>{st.save();await st.flush()}")
        edited = []
        pdf_puts = []
        p.on('request', lambda r: pdf_puts.append(r.url) if r.method=='PUT' and '/files/pdf/' in r.url else None)

        # A request barrier fixes the order even on a fast machine. Do not release
        # the actual PDF PUT until the new highlight is in browser storage.
        def upload(route):
            self.assertTrue(p.evaluate("st._connecting && !st._remoteReady"))
            self.assertFalse((self.data/'state.json').exists())
            self.first_edit(p)
            edited.append(p.evaluate("""async()=>
                (await (await import('/src/state/db.js')).dbGetAppState()).notes.length"""))
            route.continue_()

        p.route(self.base+'api/storage/files/pdf/p', upload, times=1)
        p.unroute(status)
        p.evaluate("window.dispatchEvent(new Event('online'))")
        self.check_first_library(p, {'incoming':content})
        self.assertEqual(edited, [2])
        self.assertEqual(len(pdf_puts), 1)

    def test_first_multiple_pending(self):
        p = self.page
        content = self.first_library(p)
        p.evaluate("""async()=>{
            const db=await import('/src/state/db.js')
            const {emptyState,newNote}=await import('/src/state/schema.js')
            const state=await db.dbGetAppState()
            for(let i=0;i<3;i++){
                if(i===1) state.notes.push(newNote({id:'highlight',paperId:'p',quote:'added',
                    color:'blue',anchor:{kind:'pdf',page:1,rects:[{x:.1,y:.2,w:.15,h:.02}]}}))
                if(i===2) Object.assign(state.settings,{theme:'dark',pdfNight:true})
                await db.dbPutAppState(state,Date.now(),false,{writer:'previous-'+i,seq:1,at:i,
                    legacy:true,staticFiles:i===0,state,base:emptyState()})
            }
        }""")
        writes = []
        p.on('request', lambda r: writes.append(r.url) if r.method=='PUT' and r.url.endswith('/state') else None)
        p.reload()
        self.boot(p)
        self.assertEqual(len(writes),1)
        self.check_first_library(p, {'incoming':content})

    def ready_after_migration(self, p):
        p.wait_for_function("st._remoteReady && !st._connecting && st.syncStatus==='synced'", timeout=12000)

    def migration_mark(self, p, label):
        p.evaluate("""async label=>{
            const {newNote}=await import('/src/state/schema.js')
            st.state.notes.push(newNote({id:label,paperId:'p',type:'highlight',quote:label,
                color:'blue',anchor:{kind:'pdf',page:1,rects:[{x:.1,y:label==='a'?.2:.3,w:.15,h:.02}]}}))
            st.save()
            await st.flush()
        }""",label)

    def check_migration_reader(self, content, quotes, existing=False, translation=None):
        state = self.disk()
        files = self.data/'files'
        papers = state['papers']
        print(self._testMethodName, 'disk papers', len(papers), 'quotes',
              [n['quote'] for n in state['notes']], flush=True)
        self.assertEqual(len(papers),2 if existing else 1)
        if existing:
            self.assertEqual((files/'pdf/p').read_bytes(),pdf('other',3))
            self.assertEqual(json.loads((files/'translations/p').read_text())['map'],{'a':'other'})
            self.assertEqual(state['reviews']['p']['human']['summary'],'other')
            self.assertEqual([n['text'] for n in state['notes'] if n['paperId']=='p'],['other'])
        paper, = [row for row in papers if row['title']=='incoming']
        key = paper['id']
        self.assertTrue(paper['hasPdf'])
        self.assertEqual((files/'pdf'/key).read_bytes(),content)
        self.assertEqual(state['reviews'][key]['human']['summary'],'incoming')
        notes = [n for n in state['notes'] if n['paperId']==key]
        self.assertCountEqual([n['quote'] for n in notes], ['previous',*quotes])
        self.assertEqual(len(state['notes']),len(notes)+int(existing))
        if translation is not None:
            self.assertEqual(json.loads((files/'translations'/key).read_text()),translation)
        else:
            self.assertEqual(json.loads((files/'translations'/key).read_text())['map'],{'a':'incoming'})
        p = self.tab()
        p.evaluate("location.hash='#/library'")
        expect(p.locator('#view [data-open]')).to_have_count(len(papers))
        p.locator(f'#view [data-open="{key}"]').click()
        expect(p.locator('#pageTotal')).to_have_text('3')
        expect(p.locator('.pdf-page[data-page="1"] canvas')).to_be_visible()
        expect(p.locator('.pdf-hl.comment')).to_have_count(1)
        expect(p.locator('.pdf-hl.hl-blue')).to_have_count(len(quotes))
        if translation is not None:
            expect(p.locator('#transBtn')).to_have_text('对照译文')
            if p.locator('#transBtn').get_attribute('aria-pressed')!='true':
                p.locator('#readMore summary').click()
                p.locator('#transBtn').click()
            expect(p.locator('.zh-para').filter(has_text='新译文').first).to_be_visible()
        p.evaluate('st.flush()')

    def migration_tabs(self, scenario, existing=False):
        a = self.page
        if existing:
            self.first_library(a,'other')
            a.reload()
            self.boot(a)
            a = self.tab()
        content = self.first_library(a)
        ctx = a.context
        status = self.base+'api/storage/status'
        url = self.base+'api/storage/state'
        ctx.route(status,lambda r:r.fulfill(status=404))
        a.reload()
        self.boot(a)
        # A previous static session left an outbox. The two readers share the
        # library but their writes must never reuse a (writer, sequence) pair.
        a.evaluate('async()=>{st.save();await st.flush()}')
        a.reload()
        self.boot(a)
        quotes = []
        if scenario=='new-tab':
            ctx.unroute(status)
            b = self.tab(ctx)
        else:
            b = self.tab(ctx)
            if scenario.startswith('503'):
                ctx.route(url,lambda r:r.continue_() if r.request.method=='GET'
                          else r.fulfill(status=503,json={}))
            if scenario=='late':
                b.route(status,lambda r:r.fulfill(status=404))
            ctx.unroute(status)
            if scenario.startswith('503'):
                for p in (a,b):
                    p.wait_for_function("st.syncStatus==='error' && !st._connecting")
                self.migration_mark(a,'a')
                quotes.append('a')
                if scenario=='503-both':
                    self.migration_mark(b,'b')
                    quotes.append('b')
                ctx.unroute(url)
            if scenario=='late':
                self.ready_after_migration(a)
                self.assertFalse(b.evaluate('st._remoteReady'))
                quotes.append(self.first_mouse_edit(b))
                self.assertEqual(b.evaluate("st.state.notes.length"),2)
                b.unroute(status)
        for p in (a,b):
            self.ready_after_migration(p)
        self.check_migration_reader(content,quotes,existing)
        for p in (a,b):
            # Opening the reader journals a last-opened time as a normal write.
            p.evaluate("location.hash='#/library'")
            p.locator('#libSearch').wait_for()
            p.evaluate('st.flush()')
        for p in (a,b):
            p.reload()
            self.boot(p)
            self.assertEqual(p.evaluate('st.state.notes.length'),1+len(quotes)+int(existing))
            self.assertEqual(p.evaluate("async()=>(await (await import('/src/state/db.js')).dbPending()).length"),0)

    def test_boundary_idle(self):
        self.migration_tabs('idle')

    def test_boundary_new_tab(self):
        self.migration_tabs('new-tab')

    def test_boundary_503_one(self):
        self.migration_tabs('503-one')

    def test_boundary_503_both(self):
        self.migration_tabs('503-both')

    def test_boundary_late(self):
        self.migration_tabs('late')

    def test_boundary_late_mapped(self):
        self.migration_tabs('late',existing=True)

    def file_migration(self, fault, initial, reload=False, existing=False, ui=False):
        p=self.page
        if existing:
            self.first_library(p,'other')
            p.reload()
            self.boot(p)
            p=self.tab()
        content=self.first_library(p)
        def write_translation(size):
            return p.evaluate("""async size=>{
                const db=await import('/src/state/db.js')
                if(!size) return db.dbDeleteTranslation('p')
                const {textKey}=await import('/src/domain/translate.js')
                const map=Object.fromEntries(Array.from({length:size-1},(_,i)=>['k'+i,'译文'+i]))
                map[textKey('incoming')]=size===38?'旧译文':'新译文'
                const value={map,meta:{count:size}}
                await db.dbPutTranslation('p',value)
                return value
            }""",size)
        old=write_translation(initial)
        url=self.base+'api/storage/state'
        def fail(route):
            if route.request.method=='GET':
                return route.continue_()
            if fault=='lost':
                self.assertEqual(route.fetch().status,200)
                return route.abort()
            route.fulfill(status=503,json={})
        p.route(url,fail)
        p.reload()
        self.boot(p)
        self.assertEqual(p.evaluate('st.syncStatus'),'error')
        self.assertEqual((self.data/'state.json').exists(),fault=='lost' or existing)
        key=next(row['id'] for row in self.disk()['papers'] if row['title']=='incoming') if existing else 'p'
        target=self.data/'files/translations'/key
        if initial:
            self.assertEqual(json.loads(target.read_text()),old)
        else:
            self.assertFalse(target.exists())
        if ui:
            latest=self.translate_during_retry(p,target)
        else:
            latest=write_translation(91)
            # These are file-only changes, without a state save.
            await_files="""async()=>{
                const db=await import('/src/state/db.js')
                await db.dbPutText('p',{pages:['fresh']})
                await db.dbPutThumb('e',new Blob(['new-thumb']))
            }"""
            p.evaluate(await_files)
        p.unroute(url)
        if reload:
            p.reload()
            self.boot(p)
            self.assertEqual(p.evaluate("st.syncStatus"),'synced')
        self.ready_after_migration(p)
        self.assertTrue(target.exists())
        print(self._testMethodName,'translation local/disk',len(latest['map']),
              len(json.loads(target.read_text())['map']),flush=True)
        self.check_migration_reader(content,[],existing,latest)
        if not ui:
            self.assertEqual(json.loads((self.data/'files/texts'/key).read_text())['pages'],['fresh'])
            event=next(e for e in self.disk()['events'] if e['paperId']==key)
            self.assertEqual((self.data/'files/thumbs'/event['id']).read_text(),'new-thumb')

    def test_boundary_503_file(self):
        self.file_migration(503,38)

    def test_boundary_503_refresh(self):
        self.file_migration(503,38,reload=True)

    def test_boundary_lost_new(self):
        self.file_migration('lost',0)

    def test_boundary_lost_continue(self):
        self.file_migration('lost',38)

    def test_boundary_lost_mapped(self):
        self.file_migration('lost',38,existing=True)

    def test_boundary_503_ui(self):
        self.file_migration(503,0,ui=True)

    def translate_during_retry(self,p,target):
        p.evaluate("""async()=>{
            const ai=st.state.settings.ai
            ai.enabled=true;ai.provider='openai'
            ai.providers.openai.apiKey='SYNTHETIC_ONLY'
            ai.providers.openai.baseUrl=location.origin+'/mock'
            st.save();await st.flush()
            location.hash='#/read/p'
        }""")
        chunks=[]
        def answer(route):
            prompt=route.request.post_data_json['messages'][-1]['content']
            count=int(prompt.split('下面 ')[1].split(' 段')[0])
            translation='\n\n'.join(f'[{i+1}] 新译文 {len(chunks)}-{i}' for i in range(count))
            chunks.append((route,translation))
        p.route(self.base+'mock/chat/completions',answer)
        expect(p.locator('#pageTotal')).to_have_text('3')
        expect(p.locator('#transBtn')).to_have_text('全文翻译')
        with p.expect_request('**/mock/chat/completions'):
            p.locator('#readMore summary').click()
            p.locator('#transBtn').click()
        def respond(route,translation):
            data=json.dumps({'choices':[{'delta':{'content':translation}}]})
            route.fulfill(content_type='text/event-stream',body='data: '+data+'\n\ndata: [DONE]\n\n')
        def wait_chunk(index):
            # Wait on a request, not on elapsed time.
            if len(chunks)<=index:
                with p.expect_request('**/mock/chat/completions'):
                    pass
            self.assertGreater(len(chunks),index)
        wait_chunk(0)
        respond(*chunks[0])
        local="""async()=> (await (await import('/src/state/db.js')).dbGetTranslation('p'))"""
        p.wait_for_function("async()=>!!(await (await import('/src/state/db.js')).dbGetTranslation('p'))")
        partial=p.evaluate(local)
        p.evaluate('st.resume()')
        self.assertEqual(json.loads(target.read_text()),partial)
        wait_chunk(1)
        for chunk in chunks[1:]:
            respond(*chunk)
        expect(p.locator('#toasts')).to_contain_text('全文翻译完成')
        latest=p.evaluate(local)
        self.assertGreater(len(latest['map']),len(partial['map']))
        print('UI partial/full',len(partial['map']),len(latest['map']),flush=True)
        return latest

    def test_boundary_three_tabs(self):
        a=self.page
        content=self.first_library(a)
        status=self.base+'api/storage/status'
        ctx=a.context
        ctx.route(status,lambda r:r.fulfill(status=404))
        a.reload()
        self.boot(a)
        b,c=self.tab(ctx),self.tab(ctx)
        self.migration_mark(a,'a')
        self.migration_mark(b,'b')
        c.route(status,lambda r:r.fulfill(status=404))
        ctx.unroute(status)
        for p in (a,b):
            self.ready_after_migration(p)
        self.migration_mark(c,'c')
        c.unroute(status)
        self.ready_after_migration(c)
        self.check_migration_reader(content,['a','b','c'])

    def test_boundary_lost_then_deleted(self):
        p=self.page
        self.first_library(p)
        url=self.base+'api/storage/state'
        def lost(route):
            if route.request.method=='GET':
                return route.continue_()
            self.assertEqual(route.fetch().status,200)
            route.abort()
        p.route(url,lost)
        p.reload()
        self.boot(p)
        self.assertEqual(p.evaluate('st.syncStatus'),'error')
        p.route(self.base+'api/storage/status',lambda r:r.fulfill(status=404))
        self.assertTrue(self.delete(self.tab()))
        self.migration_mark(p,'b')
        p.unroute(url)
        p.unroute(self.base+'api/storage/status')
        p.reload()
        self.boot(p)
        self.ready_after_migration(p)
        self.assertFalse(any(row['id']=='p' for row in self.disk()['papers']))
        self.assertFalse((self.data/'files/pdf/p').exists())
        self.assertTrue(any(c['path']=='notes.b' for c in self.disk()['syncConflicts']))

    def test_boundary_version_conflict(self):
        p=self.page
        self.first_library(p)
        url=self.base+'api/storage/state'
        p.route(url,lambda r:r.continue_() if r.request.method=='GET' else r.fulfill(status=503,json={}))
        p.reload()
        self.boot(p)
        self.assertEqual(p.evaluate('st.syncStatus'),'error')
        target=self.data/'files/translations/p'
        self.assertEqual(json.loads(target.read_text())['map']['a'],'incoming')
        other=self.tab()
        other.evaluate("""async()=>{
            const db=await import('/src/state/db.js')
            await db.dbPutTranslation('p',{map:{a:'external'}})
        }""")
        p.evaluate("""async()=>{
            const db=await import('/src/state/db.js')
            await db.dbPutTranslation('p',{map:{a:'local'}})
        }""")
        p.unroute(url)
        with p.expect_response('**/api/storage/files/translations/p') as updated:
            p.evaluate('st.resume()')
        self.assertEqual(updated.value.status,412)
        self.assertEqual(p.evaluate('st.syncStatus'),'error')
        self.assertEqual(json.loads(target.read_text())['map']['a'],'external')
        self.assertEqual(p.evaluate("""async()=>
            (await (await import('/src/state/db.js')).dbGetTranslation('p')).map.a"""),'local')

    def test_boundary_secret_isolation(self):
        p=self.page
        self.first_library(p)
        p.evaluate("""()=>localStorage.setItem('paper-reading-keys-v2',
            JSON.stringify({openai:{apiKey:'SYNTHETIC_ONLY_MIGRATION'}}))""")
        url=self.base+'api/storage/state'
        p.route(url,lambda r:r.continue_() if r.request.method=='GET' else r.fulfill(status=503,json={}))
        p.reload()
        self.boot(p)
        self.assertEqual(p.evaluate('st.syncStatus'),'error')
        self.migration_mark(p,'a')
        def audit():
            return p.evaluate("""async()=>{
                const marker='SYNTHETIC_ONLY_MIGRATION'
                const {DB_NAME,dbPending,dbRecovery}=await import('/src/state/db.js')
                const read=r=>new Promise((ok,fail)=>{r.onsuccess=()=>ok(r.result);r.onerror=()=>fail(r.error)})
                const db=await read(indexedDB.open(DB_NAME))
                const stores=[...db.objectStoreNames]
                const values=await Promise.all(stores.map(n=>read(db.transaction(n).objectStore(n).getAll())))
                db.close()
                const backup=(await import('/src/domain/export.js')).exportJSON(st.state)
                return {keys:Object.keys(localStorage).filter(k=>localStorage.getItem(k).includes(marker)),
                    database:JSON.stringify(values).includes(marker),backup:backup.includes(marker),
                    checkpoint:(await dbPending()).some(e=>!!e.migration),recovery:!!(await dbRecovery())}
            }""")
        safe={'keys':['paper-reading-keys-v2'],'database':False,'backup':False}
        self.assertEqual(audit(),dict(safe,checkpoint=True,recovery=False))
        p.unroute(url)
        p.evaluate('st.resume()')
        self.ready_after_migration(p)
        p.route(url,lambda r:r.fulfill(status=412,json={}) if r.request.method=='PUT' else r.continue_())
        self.assertFalse(self.delete(p))
        self.assertEqual(audit(),dict(safe,checkpoint=False,recovery=True))
        p.evaluate("location.hash='#/settings'")
        for button in ('#exportJson','#exportRecovery'):
            with p.expect_download() as event:
                p.locator(button).click()
            self.assertNotIn('SYNTHETIC_ONLY_MIGRATION',event.value.path().read_text())
        self.assertFalse(any(b'SYNTHETIC_ONLY_MIGRATION' in f.read_bytes()
                            for f in self.data.rglob('*') if f.is_file()))

    def static_start(self, clear=False):
        p = self.page
        self.original = self.first_library(p)
        if clear:
            p.evaluate("""async()=>{
                const db=await import('/src/state/db.js')
                const s=await db.dbGetAppState()
                s.notes=[]
                await db.dbPutAppState(s)
                localStorage.setItem('paper-reading-v2',JSON.stringify(s))
            }""")
        self.status = self.base+'api/storage/status'
        p.context.route(self.status,lambda r:r.fulfill(status=404))
        p.reload()
        self.boot(p)
        return p

    def reopen(self,p,online=False):
        ctx = p.context
        p.evaluate('st.flush()')
        p.close()
        if online:
            ctx.unroute(self.status)
        return self.tab(ctx)

    def revise(self,p,value):
        p.evaluate("""async text=>{
            st.state.notes[0].text=text
            st.save()
            await st.flush()
        }""",value)

    def check_revision(self,p,text):
        self.ready_after_migration(p)
        state=self.disk()
        notes=[n['text'] for n in state['notes']]
        conflicts=state.get('syncConflicts',[])
        print(self._testMethodName,'disk',notes,'conflicts',len(conflicts),flush=True)
        self.assertEqual([row['id'] for row in state['papers']],['p'])
        self.assertEqual((self.data/'files/pdf/p').read_bytes(),self.original)
        self.assertEqual(notes,[text])
        self.assertEqual(conflicts,[])
        fresh=self.tab()
        fresh.evaluate("location.hash='#/read/p'")
        expect(fresh.locator('#pageTotal')).to_have_text('3')
        expect(fresh.locator('.pdf-hl.comment')).to_have_count(1)
        fresh.locator('#assistantRail').click()
        fresh.locator('[data-tab="notes"]').click()
        expect(fresh.locator('.note-card')).to_have_count(1)
        expect(fresh.locator('.note-card')).to_contain_text(text)
        fresh.evaluate('st.flush()')

    def test_n2_mouse_note(self):
        p=self.static_start(clear=True)
        p.evaluate("location.hash='#/read/p'")
        line='Unique1 line 0 in column 40.'
        span=p.locator('.pdf-page[data-page="1"] .textLayer span').filter(has_text=line)
        expect(span).to_be_visible()
        span.scroll_into_view_if_needed()
        box=span.bounding_box()
        y=box['y']+box['height']/2
        p.mouse.move(box['x']+1,y)
        p.mouse.down()
        p.mouse.move(box['x']+box['width']-1,y,steps=12)
        p.mouse.up()
        expect(p.locator('#selToolbar')).to_be_visible()
        self.assertEqual(p.evaluate('getSelection().toString().trim()'),line)
        p.locator('#selToolbar [data-act=note]').click()
        p.locator('#noteText').fill('initial thought')
        p.locator('#popover [data-save]').click()
        expect(p.locator('.pdf-hl.comment')).to_have_count(1)
        p=self.reopen(p)
        p.evaluate("location.hash='#/read/p'")
        p.locator('#assistantRail').click()
        p.locator('[data-tab="notes"]').click()
        p.locator('[data-edit-note]').click()
        expect(p.locator('#noteText')).to_have_value('initial thought')
        p.locator('#noteText').fill('revised thought')
        p.locator('#popover [data-save]').click()
        expect(p.locator('.note-card')).to_contain_text('revised thought')
        self.check_revision(self.reopen(p,True),'revised thought')

    def test_n2_versions(self):
        p=self.static_start()
        for version in ('v1','v2','v3'):
            self.revise(p,version)
            p=self.reopen(p,version=='v3')
        self.check_revision(p,'v3')

    def test_n2_upload(self):
        p=self.static_start()
        self.revise(p,'v2')
        edited=[]
        def change(route):
            self.assertTrue(p.evaluate('st._connecting'))
            self.revise(p,'v3')
            edited.append(p.evaluate("async()=>(await (await import('/src/state/db.js')).dbGetAppState()).notes[0].text"))
            route.continue_()
        p.route(self.base+'api/storage/files/pdf/p',change,times=1)
        p.context.unroute(self.status)
        p.evaluate('st.resume()')
        self.assertEqual(edited,['v3'])
        self.check_revision(p,'v3')

    def test_n2_lost(self):
        p=self.page
        self.original=self.first_library(p)
        url=self.base+'api/storage/state'
        def ambiguous(route):
            if route.request.method=='GET':
                return route.continue_()
            self.assertEqual(route.fetch().status,200)
            route.abort()
        p.route(url,ambiguous)
        p.reload()
        self.boot(p)
        self.assertEqual(p.evaluate('st.syncStatus'),'error')
        self.revise(p,'v2')
        p.evaluate('st.resume()')
        self.assertEqual(self.disk()['notes'][0]['text'],'v2')
        self.revise(p,'v3')
        p.unroute(url)
        p.evaluate('st.resume()')
        self.check_revision(p,'v3')

    def test_n2_review(self):
        p=self.static_start()
        for version in ('v1','v2','v3'):
            p.evaluate("""async text=>{
                const {newKnowledge}=await import('/src/state/schema.js')
                st.state.reviews.p.human.summary=text
                if(!st.state.knowledge.length)
                    st.state.knowledge.push(newKnowledge({id:'k',paperId:'p',term:'term'}))
                st.state.knowledge[0].meaning=text
                st.save()
                await st.flush()
            }""",version)
            p=self.reopen(p,version=='v3')
        state=self.disk()
        self.assertEqual(state['reviews']['p']['human']['summary'],'v3')
        self.assertEqual([v['meaning'] for v in state['knowledge']],['v3'])
        self.check_revision(p,'incoming')

    def test_n2_static_delete(self):
        p=self.static_start()
        p.evaluate("""async()=>{
            const {newPaper}=await import('/src/state/schema.js')
            st.state.papers.push(newPaper({id:'q',title:'to remove'}))
            st.state.notes[0].text='to remove'
            st.save()
            await st.flush()
        }""")
        p=self.reopen(p)
        p.evaluate("st.commit(s=>{s.notes=[];s.papers=s.papers.filter(x=>x.id!=='q')})")
        self.ready_after_migration(self.reopen(p,True))
        self.assertEqual([x['id'] for x in self.disk()['papers']],['p'])
        self.assertEqual(self.disk()['notes'],[])

    def test_n4_bounded_static(self):
        p=self.static_start()
        sizes=[]
        for i in range(16):
            measurement=p.evaluate("""async i=>{
                const {DB_NAME,APP_STATE,dbPending}=await import('/src/state/db.js')
                const read=r=>new Promise((ok,fail)=>{r.onsuccess=()=>ok(r.result);r.onerror=()=>fail(r.error)})
                st.state.papers[0].abstract='s'.repeat(400000)
                st.state.papers[0].readerPos={page:1+i%3,fraction:i/20}
                if(i===15) st.state.settings.ai.providers.openai.apiKey='SYNTHETIC_ONLY_STATIC'
                st.save()
                await st.flush()
                const db=await read(indexedDB.open(DB_NAME))
                const rows=await read(db.transaction(APP_STATE).objectStore(APP_STATE).getAll())
                db.close()
                return [(await dbPending()).length,new Blob([JSON.stringify(rows)]).size,
                    Object.keys(localStorage).filter(k=>k.startsWith('paper-reading-pending:')).length]
            }""",i)
            sizes.append(measurement)
            p=self.reopen(p)
        print('N4 [pending, IndexedDB app_state bytes, LS journal]',sizes,flush=True)
        self.assertTrue(p.evaluate("st.state.settings.ai.providers.openai.apiKey==='SYNTHETIC_ONLY_STATIC'"))
        self.assertLessEqual(max(n for n,_,_ in sizes),2)
        self.assertLessEqual(max(n for _,_,n in sizes),2)
        self.assertLess(max(size for _,size,_ in sizes),sizes[0][1]*2)
        p=self.reopen(p,True)
        self.check_revision(p,'incoming')
        self.assertEqual(self.disk()['papers'][0]['readerPos']['fraction'],.75)
        self.assertEqual(len(self.disk()['papers'][0]['abstract']),400000)
        self.assertNotIn('SYNTHETIC_ONLY_STATIC',(self.data/'state.json').read_text())

    def conflicting_translation(self, changed):
        a=self.static_start()
        b=self.tab(a.context)
        b.route(self.status,lambda r:r.fulfill(status=404))
        a.context.unroute(self.status)
        a.evaluate('st.resume()')
        self.ready_after_migration(a)
        external=self.tab()
        external.evaluate("""async()=>{
            const db=await import('/src/state/db.js')
            await db.dbPutTranslation('p',{map:{a:'external'}})
        }""")
        b.evaluate("""async changed=>{
            const db=await import('/src/state/db.js')
            if(changed) await db.dbPutTranslation('p',{map:{a:'local revision'}})
            await db.dbPutText('p',{pages:['fresh text']})
            st.state.papers[0].tags=['local tag']
        }""",changed)
        self.migration_mark(b,'b')
        uploads=[]
        b.on('response',lambda r:uploads.append(r.status) if r.request.method=='PUT'
             and '/files/translations/' in r.url else None)
        b.unroute(self.status)
        b.evaluate('st.resume()')
        target=self.data/'files/translations/p'
        print(self._testMethodName,'B',b.evaluate('st.syncStatus'),'uploads',uploads,
              'disk notes',len(self.disk()['notes']),flush=True)
        self.assertEqual(json.loads(target.read_text())['map']['a'],'external')
        self.assertEqual(b.evaluate('st.syncStatus'),'synced')
        self.assertEqual(uploads,[412] if changed else [])
        self.assertEqual(self.disk()['papers'][0]['tags'],['local tag'])
        self.assertEqual(json.loads((self.data/'files/texts/p').read_text())['pages'],['fresh text'])
        self.assertEqual([n['quote'] for n in self.disk()['notes']],['previous','b'])
        if changed:
            expect(b.locator('#toasts')).to_contain_text('冲突')
            b.evaluate("location.hash='#/settings'")
            with b.expect_download() as download:
                b.locator('#exportRecovery').click()
            self.assertIn('local revision',download.value.path().read_text())
        else:
            expect(b.locator('#toasts')).not_to_contain_text('冲突')
        a.reload()
        self.boot(a)
        for client,label in [(b,'after-b'),(a,'after-a'),(self.tab(a.context),'new-tab')]:
            self.ready_after_migration(client)
            self.migration_mark(client,label)
            self.assertEqual(client.evaluate('st.syncStatus'),'synced')
        self.assertCountEqual([n['quote'] for n in self.disk()['notes']],
                              ['previous','b','after-a','after-b','new-tab'])
        self.assertEqual(json.loads(target.read_text())['map']['a'],'external')
        self.assertEqual((self.data/'files/pdf/p').read_bytes(),self.original)

    def test_n3_both_changed(self):
        self.conflicting_translation(True)

    def test_n3_external_only(self):
        self.conflicting_translation(False)

    def test_migration(self):
        for i,p in enumerate((self.page, self.tab())):
            p.evaluate("""async i=>{
                const db=await import('/src/state/db.js')
                const {emptyState,newPaper,newNote,newReview,newEvent}=await import('/src/state/schema.js')
                db.setDbStorageMode('indexeddb')
                const s=emptyState()
                for(const id of ['collision','other'+i]){
                    s.papers.push(newPaper({id,title:id+i,hasPdf:true}))
                    s.notes.push(newNote({paperId:id,id:'note'+id,text:'note'+i}))
                    s.events.push(newEvent({paperId:id,id:'event'+id}))
                    s.reviews[id]=newReview(id);s.reviews[id].human.summary='summary'+i
                    await db.dbPut(id,new Blob(['bytes'+i]))
                    await db.dbPutText(id,{pages:['text'+i]})
                    await db.dbPutTranslation(id,{map:{a:'translation'+i}})
                    await db.dbPutThumb('event'+id,new Blob(['thumb'+i]))
                }
                await db.dbPutAppState(s)
                localStorage.setItem('paper-reading-v2',JSON.stringify(s))
                localStorage.removeItem('paper-reading-meta-v2')
            }""", i)
            p.reload()
            self.boot(p)
            p.evaluate('st.flush()')
        s = self.disk()
        self.assertEqual(len(s['papers']), 4)
        for paper in s['papers']:
            key = paper['id']
            i = paper['title'][-1]
            self.assertEqual(s['reviews'][key]['human']['summary'], 'summary'+i)
            self.assertIn('note'+i, [n['text'] for n in s['notes'] if n['paperId']==key])
            event = next(e['id'] for e in s['events'] if e['paperId']==key)
            files = self.data/'files'
            self.assertEqual((files/'pdf'/key).read_text(), 'bytes'+i)
            self.assertEqual((files/'thumbs'/event).read_text(), 'thumb'+i)
            self.assertIn('text'+i, (files/'texts'/key).read_text())
            self.assertIn('translation'+i, (files/'translations'/key).read_text())
        self.page.reload()
        self.boot(self.page)
        self.assertEqual(len(self.disk()['papers']), 4)

    def delete(self,p):
        p.evaluate("""async()=>{window.deleting=(await import('/src/ui/paper-edit.js')).deletePaperFlow('p')}""")
        p.locator('[data-ok]').click()
        return p.evaluate('window.deleting')

    def test_lost_delete_response(self):
        p=self.page
        self.seed(p)
        def lost(route):
            self.assertEqual(route.fetch().status,200)
            route.abort()
        p.route(self.base+'api/storage/state',lost,times=1)
        self.assertFalse(self.delete(p))
        self.assertEqual(p.evaluate('st.state.papers[0].id'),'p')
        self.assertTrue(all((self.data/'files'/bucket/'p').exists() for bucket in ('pdf','texts','translations')))
        self.assertFalse(self.disk()['papers'])
        p.reload()
        self.boot(p)
        before=p.evaluate("async()=>(await (await import('/src/state/db.js')).dbRecovery()).before")
        self.assertEqual(before['papers'][0]['id'],'p')
        self.assertEqual(before['notes'][0]['text'],'old')

    def test_delete(self):
        p = self.page
        self.seed(p)
        other = self.tab()
        other.evaluate("async()=>{st.state.settings.theme='dark';st.save();await st.flush()}")
        self.assertFalse(self.delete(p))
        self.assertEqual(self.disk()['papers'][0]['id'], 'p')
        p.reload()
        self.boot(p)
        p.context.set_offline(True)
        self.assertFalse(self.delete(p))
        p.context.set_offline(False)
        self.assertEqual(p.evaluate("st.state.papers[0].id"), 'p')
        paths=[self.data/'files'/bucket/'p' for bucket in ('pdf','texts','translations')]
        self.assertTrue(all(x.exists() for x in paths))
        p.reload()
        self.boot(p)
        self.assertTrue(self.delete(p))
        self.assertFalse(any(x.exists() for x in paths))
        self.assertFalse(self.disk()['papers'])

    def upload(self,p,body,name='synthetic.pdf'):
        p.locator('#fileInput').set_input_files({'name': name, 'mimeType':'application/pdf','buffer':body})
        p.locator('#nightBtn').wait_for()

    def submit_id(self,p):
        if p.locator('#libMore').count():
            p.locator('#libMore summary').click()
        p.locator('[data-identifier]').first.click()
        p.locator('#identifier').fill('2612.12345')
        p.locator('#idImportSubmit').click()

    def test_download(self):
        p=self.page
        atom='<feed><entry><id>https://arxiv.org/abs/2612.12345</id><title>Synthetic Methods</title></entry></feed>'
        p.route('https://export.arxiv.org/**',lambda r:r.fulfill(body=atom,headers={'Access-Control-Allow-Origin':'*'}))
        content=pdf()
        self.source.extend([(content[:1000],len(content)),(b'%PDF-1.4 broken %%EOF',0),(content,0)])
        for status in (502,200):
            with p.expect_response('**/api/arxiv/pdf?*') as response:
                self.submit_id(p)
            self.assertEqual(response.value.status,status)
            p.locator('[data-import-result]').wait_for()
            p.locator('[data-finish]').click()
            record=next(x for x in self.disk()['papers'] if not x['demo'])
            self.assertFalse(record['hasPdf'])
            self.assertFalse((self.data/'files'/'pdf'/record['id']).exists())
        self.submit_id(p)
        p.locator('#nightBtn').wait_for()
        self.assertEqual((self.data/'files'/'pdf'/record['id']).read_bytes(),content)
        self.assertEqual(len([x for x in self.disk()['papers'] if not x['demo']]),1)

    def test_association_interrupted(self):
        p=self.page
        p.evaluate("""async()=>{
            const {newPaper}=await import('/src/state/schema.js')
            st.state.papers=[newPaper({id:'p',arxivId:'2612.12345',title:'Synthetic Methods'})]
            st.save();await st.flush()
        }""")
        content=pdf()
        self.source.extend([(content,0)]*3)
        def cancel_after_upload(route):
            response=route.fetch()
            p.locator('.modal-close').click()
            route.fulfill(response=response)
        p.route('**/api/storage/files/pdf/p',cancel_after_upload,times=1)
        self.submit_id(p)
        p.locator('#modal').wait_for(state='hidden')
        p.wait_for_timeout(200)
        self.assertFalse(self.disk()['papers'][0]['hasPdf'])
        self.assertEqual((self.data/'files/pdf/p').read_bytes(),content)
        p.route(self.base+'api/storage/state',lambda r:r.fulfill(status=412,json={}),times=1)
        self.submit_id(p)
        p.locator('#idImportStatus .danger-banner').wait_for()
        self.assertFalse(self.disk()['papers'][0]['hasPdf'])
        self.assertFalse(p.evaluate('st.state.papers[0].hasPdf'))
        self.assertEqual((self.data/'files/pdf/p').read_bytes(),content)
        p.locator('#idImportSubmit').click()
        p.locator('#nightBtn').wait_for()
        self.assertTrue(self.disk()['papers'][0]['hasPdf'])

    def test_supplement(self):
        p=self.page
        atom='<feed><entry><id>https://arxiv.org/abs/2612.12345</id><title>Cited Work</title></entry></feed>'
        p.route('https://export.arxiv.org/**',lambda r:r.fulfill(body=atom,headers={'Access-Control-Allow-Origin':'*'}))
        for title,name in [('Original Draft','2612.12345.pdf'), ('Other Material','2612.12345_supplement.pdf'),
                           ('Second Draft','2612.12345.pdf')]:
            with p.expect_response(
                    lambda r:r.url.endswith('/api/storage/state') and r.request.method=='PUT'):
                self.upload(p,pdf(title),name)
            expect(p.locator('#rTitle')).to_contain_text(title)
            p.evaluate('st.flush()')
        papers=[x for x in self.disk()['papers'] if not x['demo']]
        self.assertEqual([x['title'] for x in papers],['Original Draft','Other Material','Second Draft'])
        self.assertFalse(papers[1]['arxivId'])
        self.assertEqual(len(list((self.data/'files/pdf').glob('*'))),3)

    def test_malformed_local_pdf(self):
        p=self.page
        p.locator('#fileInput').set_input_files({'name':'bad.pdf','mimeType':'application/pdf',
                                                 'buffer':b'%PDF-1.5 broken %%EOF'})
        expect(p.locator('#toasts')).to_contain_text('无法打开')
        self.assertFalse(p.evaluate("st.state.papers.some(p=>!p.demo)"))

    def test_missing_pdf(self):
        p=self.page
        content=pdf()
        self.upload(p,content)
        key=p.evaluate("st.state.current.paperId")
        p.evaluate("""async()=>{
            const {newNote}=await import('/src/state/schema.js')
            st.state.notes.push(newNote({paperId:st.state.current.paperId,text:'keep'}))
            st.save();await st.flush()
        }""")
        target=self.data/'files'/'pdf'/key
        target.unlink()
        p.reload()
        self.boot(p)
        p.locator('#reimport').wait_for()
        self.upload(p,content)
        self.assertEqual(target.read_bytes(),content)
        self.assertEqual(self.disk()['notes'][0]['text'],'keep')
        self.assertEqual(p.evaluate('st.state.current.paperId'),key)
        stamp=target.stat().st_mtime_ns
        p.locator('#fileInput').set_input_files({'name':'repeat.pdf','mimeType':'application/pdf','buffer':content})
        expect(p.locator('#toasts')).to_contain_text('未重复导入')
        self.assertEqual(target.stat().st_mtime_ns,stamp)
        self.assertEqual(len(self.disk()['notes']),1)

    def test_retry_full(self):
        p=self.page
        self.upload(p,pdf())
        requests=[]
        def mock_ai(route):
            requests.append(route.request.post_data_json['messages'][-1]['content'])
            route.fulfill(status=503,json={'error':{'message':'synthetic'}})
        p.route(self.base+'mock/chat/completions',mock_ai)
        p.evaluate("""async()=>{
            const ai=st.state.settings.ai
            ai.enabled=true;ai.provider='openai'
            ai.providers.openai.apiKey='SYNTHETIC_ONLY'
            ai.providers.openai.baseUrl=location.origin+'/mock'
            const {newEvent}=await import('/src/state/schema.js')
            st.state.events.push(newEvent({paperId:st.state.current.paperId,id:'old',scope:'paper',
                action:'ask',question:'Synthetic question',status:'error'}))
            st.save();await st.flush()
        }""")
        p.reload()
        self.boot(p)
        p.locator('#nightBtn').wait_for()
        p.locator('#assistantRail').click()
        p.locator('[data-tab="thread"]').click()
        p.locator('[data-retry="old"]').click()
        p.wait_for_function("st.state.events.at(-1).status==='error'")
        self.assertEqual(len(requests),1)
        self.assertTrue(all('Unique'+str(i)+' line' in requests[-1] for i in range(1,13)))
        self.assertIn('Synthetic question',requests[-1])
        print('retry payload contains all 12 pages, chars',len(requests[-1]))
        self.assertNotIn('SYNTHETIC_ONLY',json.dumps(self.disk()))
        p.evaluate('st.flush()')
        p.reload()
        self.boot(p)
        p.locator('#nightBtn').wait_for()
        p.locator('#assistantRail').click()
        p.locator('[data-tab="thread"]').click()
        p.locator('[data-retry]').first.click()
        p.wait_for_function("st.state.events.at(-1).status==='error'")
        self.assertEqual(requests[0],requests[1])
        self.assertEqual(p.evaluate('st.state.events.at(-1).scope'),'paper')

    def test_translation_position(self):
        p=self.page
        self.upload(p,pdf())
        p.evaluate("""async()=>{
            const {dbPutTranslation}=await import('/src/state/db.js')
            const {textKey}=await import('/src/domain/translate.js')
            const paper=st.state.papers.find(x=>!x.demo)
            await dbPutTranslation(paper.id,{map:{[textKey('Synthetic Methods')]:'合成方法'}})
            paper.showTranslation=true
            paper.readerPos={page:9,fraction:0.53,zoom:'auto'}
            st.save();await st.flush()
        }""")
        for width,side in [(1440,True),(1100,True),(1440,False)]:
            p.set_viewport_size({'width':width,'height':900})
            p.reload()
            self.boot(p)
            p.locator('#nightBtn').wait_for()
            expect(p.locator('.with-side')).to_have_count(int(side))
            p.wait_for_timeout(1300)
            point=p.evaluate("""()=>{
                const doc=document.querySelector('#doc'),el=doc.querySelector('[data-page="9"].pdf-page')
                return (doc.scrollTop+doc.clientHeight*.4-el.offsetTop)/el.offsetHeight
            }""")
            print('width',width,'side',side,'page 9 fraction',point)
            self.assertAlmostEqual(point,.53,delta=.015)
            saved=next(x for x in self.disk()['papers'] if not x['demo'])['readerPos']
            self.assertEqual(saved['page'],9)
            self.assertAlmostEqual(saved['fraction'],.53,delta=.015)
            if width==1100:
                p.locator('#readMore summary').click()
                p.locator('#transBtn').click()
                p.evaluate('st.flush()')

    def test_library_return(self):
        p = self.page
        expect(p.locator('#libSearch')).to_be_visible()
        p.evaluate("""async () => {
            const {newPaper} = await import('/src/state/schema.js')
            st.state.papers = Array.from({length: 32}, (_,i) =>
                newPaper({id:'desk-'+i, title:'Desk study '+i, category:'医学影像',
                          status:'reading',tags:['trial'], excerptText:'A short text.'}))
            st.save()
            await st.flush()
        }""")
        p.reload()
        p.locator('#libSearch').wait_for()
        p.keyboard.press('/')
        expect(p.locator('#libSearch')).to_be_focused()
        p.keyboard.type('trial')
        p.select_option('#libCategory', '医学影像')
        p.select_option('#libStatus', 'reading')
        expect(p.locator('.library-entry')).to_have_count(32)
        p.locator('[data-open="desk-21"]').scroll_into_view_if_needed()
        top = p.locator('#view').evaluate('el => el.scrollTop')
        self.assertGreater(top, 0)
        p.locator('#view [data-open="desk-21"]').click()
        expect(p.locator('#article')).to_contain_text('A short text.')
        p.reload()
        p.locator('[aria-label="回到论文库"]').click()
        expect(p.locator('#libSearch')).to_have_value('trial')
        expect(p.locator('#libCategory')).to_have_value('医学影像')
        expect(p.locator('#libStatus')).to_have_value('reading')
        self.assertAlmostEqual(p.locator('#view').evaluate('el=>el.scrollTop'), top, delta=2)
        p.locator('[data-clear]').click()
        expect(p.locator('.resume')).to_contain_text('Desk study 21')
        p.locator('.resume').click()
        expect(p.locator('#rTitle')).to_contain_text('Desk study 21')

    def test_reading_tools(self):
        p = self.page
        self.upload(p, pdf())
        expect(p.locator('#prevPage')).to_be_disabled()
        p.locator('#nextPage').click()
        expect(p.locator('#pageInput')).to_have_value('2')
        p.locator('#prevPage').click()
        expect(p.locator('#pageInput')).to_have_value('1')
        p.locator('#pageInput').fill('1.5')
        p.locator('#pageInput').press('Enter')
        expect(p.locator('#pageInput')).to_have_value('1')
        initial = p.locator('#zoomLabel').inner_text()
        p.locator('[data-zoom="1"]').click()
        expect(p.locator('#zoomLabel')).not_to_have_text(initial)
        p.locator('#zoomLabel').click()
        expect(p.locator('#zoomLabel')).to_have_text(initial)
        expect(p.locator('#assistant')).to_be_hidden()
        p.locator('#assistantRail').click()
        expect(p.locator('#assistant')).to_be_visible()
        p.locator('#focusBtn').click()
        expect(p.locator('#assistant')).to_be_hidden()
        p.keyboard.press('Escape')
        expect(p.locator('#assistant')).to_be_visible()
        p.locator('#assistantRail').click()
        expect(p.locator('#assistant')).to_be_hidden()
        p.keyboard.press('/')
        expect(p.locator('#askBox')).to_be_focused()
        p.locator('[data-tab="notes"]').click()
        expect(p.locator('#askBox')).to_be_hidden()

    def test_narrow_notes(self):
        p = self.page
        self.upload(p, pdf())
        line = p.locator('.pdf-page[data-page="1"] .textLayer span').filter(has_text='Unique1 line 1 in column 40.')
        box = line.bounding_box()
        y = box['y'] + box['height']/2
        p.mouse.move(box['x']+1, y)
        p.mouse.down()
        p.mouse.move(box['x']+box['width']-1, y, steps=12)
        p.mouse.up()
        p.locator('#selToolbar [data-act=note]').click()
        p.locator('#noteText').fill('看这里')
        p.locator('#noteText').press('Control+Enter')
        expect(p.locator('#toasts')).to_contain_text('笔记已存本机')
        for w in (720, 390, 320):
            p.set_viewport_size(dict(width=w, height=740))
            expect(p.locator('#assistant')).to_be_hidden()
            self.assertTrue(p.locator('.reader-bar').evaluate('el => el.scrollWidth <= el.clientWidth'))
            p.locator('#nextPage').click()
            expect(p.locator('#pageInput')).to_have_value('2')
            p.locator('#assistantRail').click()
            expect(p.locator('.note-card')).to_contain_text('看这里')
            expect(p.locator('#askBox')).to_be_hidden()
            p.locator('[data-jump-note]').click()
            expect(p.locator('#assistant')).to_be_hidden()
            expect(p.locator('#pageInput')).to_have_value('1')
            expect(p.locator('.region-flash').first).to_be_visible()
            expect(p.locator('.region-flash')).to_have_count(0)

    def test_catalog_keyboard(self):
        p = self.page
        self.upload(p, pdf())
        p.locator('[aria-label="回到论文库"]').click()
        p.select_option('#libSort', 'title')
        p.fill('#libSearch', 'zero matches for this query')
        expect(p.locator('.library-entry')).to_have_count(0)
        p.locator('[data-reset]').click()
        expect(p.locator('#libSearch')).to_have_value('')
        expect(p.locator('#libSort')).to_have_value('recent')
        p.fill('#libSearch', 'synthetic methods')
        p.keyboard.press('ArrowDown')
        expect(p.locator('h3 .resume')).to_be_focused()
        p.keyboard.press('Enter')
        expect(p.locator('#pageTotal')).to_have_text('12')

    def test_note_draft_and_return(self):
        p = self.page
        self.upload(p, pdf())
        line = p.locator('.pdf-page[data-page="1"] .textLayer span').filter(has_text='Unique1 line 2 in column 40.')
        box = line.bounding_box()
        y = box['y']+box['height']/2
        p.mouse.move(box['x']+1,y)
        p.mouse.down()
        p.mouse.move(box['x']+box['width']-1,y,steps=10)
        p.mouse.up()
        p.locator('[data-act=note]').click()
        errors = []
        p.on('pageerror', lambda err: errors.append(str(err)))
        p.fill('#noteText','要保留的草稿')
        p.locator('[data-question]').check()
        p.keyboard.press('Escape')
        p.locator('[data-keep]').click()
        expect(p.locator('#noteText')).to_have_value('要保留的草稿')
        p.locator('#composer [data-save]').dblclick()
        p.locator('#assistantRail').click()
        expect(p.locator('.note-card')).to_have_count(1)
        p.locator('[data-edit-note]').click()
        p.fill('#noteText','放弃这次修改')
        p.locator('#composer [data-color=blue]').click()
        p.locator('#composer [data-cancel]').click()
        p.locator('[data-drop]').click()
        expect(p.locator('.note-card')).to_contain_text('要保留的草稿')
        self.assertEqual(p.evaluate('st.state.notes.map(n=>n.color)'), ['yellow'])
        p.locator('#noteKinds [data-facet=highlight]').click()
        expect(p.locator('.note-card')).to_have_count(0)
        p.locator('.pdf-marker').click()
        expect(p.locator('.note-card[aria-current=true]')).to_contain_text('要保留')
        p.locator('#doc').evaluate('el=>el.scrollTop=380')
        p.wait_for_timeout(140)
        p.locator('[data-jump-note]').click()
        expect(p.locator('#backBtn')).to_be_visible()
        p.locator('#backBtn').click()
        self.assertAlmostEqual(p.locator('#doc').evaluate('el=>el.scrollTop'),380,delta=2)
        expect(p.locator('.region-flash')).to_have_count(0)
        self.assertEqual(errors, [])
        p.locator('[aria-label="回到论文库"]').click()
        p.locator('.entry-notes a').last.click()
        expect(p.locator('[data-open-questions]')).to_be_checked()
        self.assertFalse(p.url.endswith('/questions'))
        p.reload()
        p.locator('#assistantRail').click()
        expect(p.locator('#noteKinds [data-facet=all]')).to_have_attribute('aria-pressed','true')

    def test_position(self):
        p=self.page
        self.upload(p,pdf())
        p.locator('#pageInput').fill('9')
        p.locator('#pageInput').press('Enter')
        expect(p.locator('#pageInput')).to_have_value('9')
        p.wait_for_function("st.state.papers.find(x=>!x.demo).readerPos.page===9")
        p.evaluate('st.flush()')
        p.set_viewport_size({'width':1000,'height':900})
        p.reload()
        self.boot(p)
        p.locator('#nightBtn').wait_for()
        p.wait_for_timeout(1300)
        self.assertEqual(p.locator('#pageInput').input_value(),'9')
        self.assertEqual(next(x for x in self.disk()['papers'] if not x['demo'])['readerPos']['page'],9)

    # ---------- V4 Chromeless & PiP Spatial Interaction Regression Suite ----------
    def test_v4_1_chromeless_zero_cls_and_four_viewports(self):
        p = self.page
        self.upload(p, pdf('Chromeless Zero CLS Study', 6))
        expect(p.locator('.pdf-page[data-page="1"] canvas')).to_be_visible()

        # Verify zero horizontal layout shift (0 CLS) when summoning Outline & Notes floating glass sheets
        before_box = p.locator('#doc .pdf-page[data-page="1"]').bounding_box()
        p.locator('#outlineBtn').click()
        expect(p.locator('#outlinePanel')).to_be_visible()
        outline_box = p.locator('#doc .pdf-page[data-page="1"]').bounding_box()
        self.assertAlmostEqual(before_box['x'], outline_box['x'], delta=0.5)
        self.assertAlmostEqual(before_box['width'], outline_box['width'], delta=0.5)

        p.locator('#assistantRail').click()
        expect(p.locator('#assistant')).to_be_visible()
        sheet_box = p.locator('#doc .pdf-page[data-page="1"]').bounding_box()
        self.assertAlmostEqual(before_box['x'], sheet_box['x'], delta=0.5)
        self.assertAlmostEqual(before_box['width'], sheet_box['width'], delta=0.5)
        p.keyboard.press('Escape')

        # Verify 1440 / 1024 / 720 / 390 across both Light and Dark themes have zero horizontal overflow
        for theme in ('light', 'dark'):
            p.evaluate("""t => {
                st.state.settings.theme = t;
                document.documentElement.dataset.theme = document.body.dataset.theme = t;
            }""", theme)
            for width, height in [(1440, 900), (1024, 768), (720, 900), (390, 844)]:
                p.set_viewport_size({'width': width, 'height': height})
                for route_hash in [None, '#/library', '#/knowledge']:
                    if route_hash:
                        p.evaluate(f"location.hash='{route_hash}'")
                        p.wait_for_selector('#view > *')
                    overflow = p.evaluate('document.documentElement.scrollWidth - window.innerWidth')
                    self.assertLessEqual(overflow, 0, f'Overflow {overflow}px at {width}px {theme} {route_hash}')
                if width <= 720:
                    dock_box = p.locator('#sidebar.edge-dock').bounding_box()
                    self.assertGreater(dock_box['y'], height - 90)
                    self.assertGreater(dock_box['width'], dock_box['height'])
                p.evaluate("location.hash='#/read/' + encodeURIComponent(st.state.current.paperId)")
                p.wait_for_selector('#dynamicIsland')

    def test_v4_2_dynamic_island_filmstrip_scrubber(self):
        p = self.page
        self.upload(p, pdf('Dynamic Island Filmstrip', 8))
        expect(p.locator('#filmstripTray')).to_be_hidden()
        p.keyboard.press('g')
        expect(p.locator('#filmstripTray')).to_be_visible()
        expect(p.locator('#filmstripTrack .filmstrip-card')).to_have_count(8)
        p.locator('#filmstripTrack [data-film-page="6"]').click()
        expect(p.locator('#pageInput')).to_have_value('6')
        expect(p.locator('#filmstripTrack [data-film-page="6"]')).to_have_class(
            'filmstrip-card is-current')

    def test_v4_3_contextual_selection_popover_and_ai_fallback(self):
        p = self.page
        self.upload(p, pdf('Contextual Popover Paper', 4))
        line = p.locator('.pdf-page[data-page="1"] .textLayer span').filter(
            has_text='Unique1 line 3 in column 40.')
        expect(line).to_be_visible()
        box = line.bounding_box()
        y = box['y'] + box['height'] / 2
        p.mouse.move(box['x'] + 2, y)
        p.mouse.down()
        p.mouse.move(box['x'] + box['width'] - 2, y, steps=10)
        p.mouse.up()
        expect(p.locator('#selToolbar')).to_be_visible()

        # Verify graceful No-Key Academic Prompt fallback on AI button click
        p.locator('#selToolbar [data-act="ai-smart"]').click()
        expect(p.locator('#popover [data-copy-prompt]')).to_be_visible()
        prompt_val = p.locator('#popover textarea.ai-fallback-prompt').input_value()
        self.assertIn('Contextual Popover Paper', prompt_val)
        self.assertIn('Unique1 line 3 in column 40.', prompt_val)
        p.keyboard.press('Escape')
        expect(p.locator('#popover')).to_be_hidden()

        # Select again and mark as unresolved question
        p.mouse.move(box['x'] + 2, y)
        p.mouse.down()
        p.mouse.move(box['x'] + box['width'] - 2, y, steps=10)
        p.mouse.up()
        p.locator('#selToolbar [data-act="question"]').click()
        p.locator('#noteText').fill('Why does non-Markovian hysteresis appear here?')
        p.locator('#composer [data-save]').click()
        expect(p.locator('.pdf-hl.question')).to_have_count(1)

    def test_v4_4_pip_crop_drag_resize_scroll_jump_and_split(self):
        p = self.page
        self.upload(p, pdf('PiP Signature Study', 10))
        p.locator('#pageInput').fill('4')
        p.locator('#pageInput').press('Enter')
        expect(p.locator('.pdf-page[data-page="4"] canvas')).to_be_visible()

        # 1. Region Crop-to-PiP on Page 4
        p.locator('#pipCropBtn').click()
        expect(p.locator('#cropModeBanner')).to_be_visible()
        p4_box = p.locator('#doc .pdf-page[data-page="4"]').bounding_box()
        p.mouse.move(p4_box['x'] + 40, p4_box['y'] + 60)
        p.mouse.down()
        p.mouse.move(p4_box['x'] + 280, p4_box['y'] + 210, steps=10)
        p.mouse.up()

        pip = p.locator('.pip-card.pip-kind-crop')
        expect(pip).to_be_visible()
        img_src = pip.locator('img.pip-crop-img').get_attribute('src')
        self.assertTrue(img_src and img_src.startswith('data:image/'))

        # 2. Drag displacement
        init_box = pip.bounding_box()
        head_box = pip.locator('[data-pip-drag]').bounding_box()
        p.mouse.move(head_box['x'] + 60, head_box['y'] + 12)
        p.mouse.down()
        p.mouse.move(head_box['x'] - 180, head_box['y'] + 90, steps=10)
        p.mouse.up()
        moved_box = pip.bounding_box()
        self.assertLess(moved_box['x'], init_box['x'] - 80)
        self.assertGreater(moved_box['y'], init_box['y'] + 40)

        # 3. Continuous bottom-right resize
        handle_box = pip.locator('[data-pip-resize]').bounding_box()
        p.mouse.move(handle_box['x'] + 6, handle_box['y'] + 6)
        p.mouse.down()
        p.mouse.move(handle_box['x'] + 76, handle_box['y'] + 56, steps=8)
        p.mouse.up()
        resized_box = pip.bounding_box()
        self.assertGreater(resized_box['width'], moved_box['width'] + 40)
        self.assertGreater(resized_box['height'], moved_box['height'] + 30)

        # 4. Scroll document far down to Page 9; verify PiP remains stably floating
        p.locator('#pageInput').fill('9')
        p.locator('#pageInput').press('Enter')
        expect(p.locator('#pageInput')).to_have_value('9')
        after_scroll_box = pip.bounding_box()
        self.assertAlmostEqual(after_scroll_box['x'], resized_box['x'], delta=1)
        self.assertAlmostEqual(after_scroll_box['y'], resized_box['y'], delta=1)

        # 5. Click Jump Back to Source Page Anchor -> returns to Page 4 with highlight flash
        pip.locator('[data-pip-jump]').click()
        expect(p.locator('#pageInput')).to_have_value('4')
        expect(p.locator('.region-flash').first).to_be_visible()

        # 6. Dual-paper Split View toggle
        p.locator('#splitViewBtn').click()
        expect(p.locator('#splitPane')).to_be_visible()
        expect(p.locator('#splitDoc .pdf-page canvas').first).to_be_visible()
        p.locator('#splitCloseBtn').click()
        expect(p.locator('#splitPane')).to_be_hidden()

    def test_v4_5_kanban_drag_drop_persistence_and_space_inspector(self):
        p = self.page
        p.evaluate("""async () => {
            const { newPaper } = await import('/src/state/schema.js');
            st.state.papers = [
                newPaper({ id: 'k-1', title: 'Kanban Drag Paper', authors: 'Chen', year: '2026', status: 'inbox' }),
                newPaper({ id: 'k-2', title: 'Deep Reading Paper', authors: 'Wang', year: '2026', status: 'reading' }),
            ];
            st.save();
            await st.flush();
        }""")
        p.evaluate("location.hash='#/library'")
        p.wait_for_selector('.kanban-board')
        expect(p.locator('.kanban-lane[data-stage="inbox"] [data-id="k-1"]')).to_have_count(1)

        # Drag k-1 from Inbox swimlane into Reading swimlane
        p.locator('.kanban-card[data-id="k-1"]').drag_to(
            p.locator('.kanban-lane[data-stage="reading"]'))
        expect(p.locator('.kanban-lane[data-stage="reading"] [data-id="k-1"]')).to_have_count(1)
        p.evaluate('st.flush()')

        # Reload and confirm IndexedDB & disk durability
        p.reload()
        self.boot(p)
        p.wait_for_selector('.kanban-board')
        expect(p.locator('.kanban-lane[data-stage="reading"] [data-id="k-1"]')).to_have_count(1)
        self.assertEqual(
            next(x['status'] for x in self.disk()['papers'] if x['id'] == 'k-1'),
            'reading',
        )

        # Select card and press Space to summon Quick Inspector
        p.locator('.kanban-card[data-id="k-1"]').click()
        p.keyboard.press('Space')
        expect(p.locator('#quickInspector')).to_be_visible()
        p.locator('#quickInspector [data-qi-rev="summary"]').fill('Verified via Space Inspector')
        p.wait_for_timeout(120)
        p.reload()
        self.boot(p)
        p.evaluate('st.flush()')
        self.assertEqual(self.disk()['reviews']['k-1']['human']['summary'], 'Verified via Space Inspector')

    def test_v4_6_cmdk_dual_pane_instant_preview_and_deep_jump(self):
        p = self.page
        content = pdf('Cauchy Strain Safety Barrier', 6)
        self.upload(p, content)
        pid = p.evaluate('st.state.current.paperId')
        p.evaluate("""async pid => {
            const { newNote } = await import('/src/state/schema.js');
            st.state.notes.push(newNote({
                id: 'n-cmdk',
                paperId: pid,
                type: 'question',
                quote: 'derive Cauchy surface strain safety barrier at 38.4 FPS',
                text: 'Can this replace wrist FBG sensor on Page 5?',
                anchor: { kind: 'pdf', page: 5, rects: [{ x: 0.1, y: 0.3, w: 0.5, h: 0.03 }] },
            }));
            st.save();
            await st.flush();
            location.hash = '#/library';
        }""", pid)
        p.wait_for_selector('.kanban-board')

        # Summon ⌘K, type keyword, arrow down/up to verify live right-pane preview update, press Enter to deep-jump!
        p.keyboard.press('Control+k')
        expect(p.locator('#cmdPalette')).to_be_visible()
        p.fill('#cmdInput', '38.4 FPS')
        expect(p.locator('#cmdPreview')).to_contain_text('38.4 FPS')
        expect(p.locator('#cmdPreview mark.cmd-mark').first).to_be_visible()
        first_preview = p.locator('#cmdPreview').inner_text()
        p.keyboard.press('ArrowDown')
        second_preview = p.locator('#cmdPreview').inner_text()
        self.assertTrue(len(first_preview) > 10 and len(second_preview) > 10)
        p.keyboard.press('ArrowUp')
        p.keyboard.press('Enter')

        # Deep-jumped straight to paper Page 5!
        expect(p.locator('#pageInput')).to_have_value('5')

    def test_v4_7_indexeddb_v4_same_origin_bidirectional_compat(self):
        """Verify 100% lossless same-origin IndexedDB v4 upgrade & rollback across 5409b7388e3c <-> 88cc8666c3d1 <-> V4."""
        import tarfile
        snapshots = {}
        for rev in ('5409b7388e3c', '88cc8666c3d1'):
            dest = Path(self.tmp.name) / f'hist_{rev}'
            if not dest.exists():
                dest.mkdir(parents=True)
                raw_tar = subprocess.check_output(['git', 'archive', rev], cwd=APP)
                with tarfile.open(fileobj=io.BytesIO(raw_tar)) as tf:
                    tf.extractall(dest, filter='data')
            snapshots[rev] = dest
        snapshots['v4'] = APP

        active_root = {'dir': snapshots['5409b7388e3c']}
        mime_map = {
            '.html': 'text/html; charset=utf-8',
            '.js': 'application/javascript; charset=utf-8',
            '.mjs': 'application/javascript; charset=utf-8',
            '.css': 'text/css; charset=utf-8',
            '.json': 'application/json; charset=utf-8',
            '.pdf': 'application/pdf',
            '.svg': 'image/svg+xml',
        }

        class SwitchableStatic(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                rel = self.path.split('?', 1)[0].lstrip('/') or 'index.html'
                if rel.startswith('api/'):
                    self.send_error(404)
                    return
                f = (active_root['dir'] / rel).resolve()
                if not str(f).startswith(str(active_root['dir'].resolve())) or not f.is_file():
                    self.send_error(404)
                    return
                data = f.read_bytes()
                self.send_response(200)
                self.send_header('Content-Type', mime_map.get(f.suffix.lower(), 'application/octet-stream'))
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        srv = ThreadingHTTPServer(('127.0.0.1', 0), SwitchableStatic)
        Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        origin = f'http://127.0.0.1:{srv.server_port}/'

        ctx = self.browser.new_context(viewport={'width': 1440, 'height': 900})
        self.addCleanup(ctx.close)
        tab = ctx.new_page()
        pdf_bytes = list(pdf('Bidirectional Compat Manuscript', 5))

        # Step 1: Seed data on historical commit 5409b7388e3c (pure static IndexedDB v4 mode)
        tab.goto(origin)
        tab.wait_for_selector('#view > *')
        tab.evaluate("""async (bytes) => {
            const { store } = await import('/src/state/store.js');
            const db = await import('/src/state/db.js');
            const { sha256Hex } = await import('/src/domain/sha256.js');
            const { newPaper, newNote, newReview, newKnowledge } = await import('/src/state/schema.js');
            const u8 = new Uint8Array(bytes);
            await db.dbPut('compat-p1', new Blob([u8], { type: 'application/pdf' }));
            store.state.papers = [newPaper({
                id: 'compat-p1', title: 'Bidirectional Compat Manuscript', authors: 'Zhang et al.',
                year: '2026', status: 'reading', hasPdf: true, hash: sha256Hex(u8), size: u8.byteLength,
                readerPos: { page: 3, fraction: 0.4, zoom: 'auto' },
            })];
            store.state.notes = [newNote({
                id: 'compat-n1', paperId: 'compat-p1', type: 'question', quote: 'Unique3 line 2',
                text: 'Seeded on 5409b7388e3c', anchor: { kind: 'pdf', page: 3, rects: [{ x: .1, y: .2, w: .3, h: .03 }] },
            })];
            store.state.reviews['compat-p1'] = newReview('compat-p1');
            store.state.reviews['compat-p1'].human.summary = 'Summary from 5409b7388e3c';
            store.state.knowledge = [newKnowledge({ id: 'compat-k1', paperId: 'compat-p1', kind: 'concept', term: 'SE(3) Invariance', meaning: 'Frame invariance' })];
            const r = store.save();
            if (r.durable) await r.durable;
        }""", pdf_bytes)

        # Step 2: Upgrade same origin directly to V4, verify 0 data loss, and add V4 edits + PiP preferences
        active_root['dir'] = snapshots['v4']
        tab.reload()
        tab.wait_for_selector('#view > *')
        v4_check = tab.evaluate("""async () => {
            const { store } = await import('/src/state/store.js');
            const db = await import('/src/state/db.js');
            const { writeV4Prefs, upsertPipCard } = await import('/src/ui/v4-state.js');
            const blob = await db.dbGet('compat-p1');
            writeV4Prefs({ boardMode: 'kanban', filmstripOpen: true });
            upsertPipCard([], { kind: 'review', paperId: 'compat-p1', title: 'PiP Review' });
            store.state.reviews['compat-p1'].human.takeaways = 'Added in V4 Chromeless';
            const r = store.save();
            if (r.durable) await r.durable;
            return {
                papers: store.state.papers.length,
                pdfSize: blob ? blob.size : 0,
                notes: store.state.notes.length,
                summary: store.state.reviews['compat-p1'].human.summary,
                terms: store.state.knowledge.length,
            };
        }""")
        self.assertEqual(v4_check['papers'], 1)
        self.assertEqual(v4_check['pdfSize'], len(pdf_bytes))
        self.assertEqual(v4_check['notes'], 1)
        self.assertEqual(v4_check['summary'], 'Summary from 5409b7388e3c')
        self.assertEqual(v4_check['terms'], 1)

        # Step 3: Roll back same origin to 88cc8666c3d1 AND 5409b7388e3c, confirming 100% lossless read & PDF render!
        for rollback_rev in ('88cc8666c3d1', '5409b7388e3c'):
            active_root['dir'] = snapshots[rollback_rev]
            tab.reload()
            tab.wait_for_selector('#view > *')
            rb_check = tab.evaluate("""async () => {
                const { store } = await import('/src/state/store.js');
                const db = await import('/src/state/db.js');
                const blob = await db.dbGet('compat-p1');
                return {
                    title: store.state.papers[0]?.title,
                    pdfSize: blob ? blob.size : 0,
                    noteText: store.state.notes[0]?.text,
                    summary: store.state.reviews['compat-p1']?.human?.summary,
                    takeaways: store.state.reviews['compat-p1']?.human?.takeaways,
                    term: store.state.knowledge[0]?.term,
                };
            }""")
            self.assertEqual(rb_check['title'], 'Bidirectional Compat Manuscript')
            self.assertEqual(rb_check['pdfSize'], len(pdf_bytes))
            self.assertEqual(rb_check['noteText'], 'Seeded on 5409b7388e3c')
            self.assertEqual(rb_check['summary'], 'Summary from 5409b7388e3c')
            self.assertEqual(rb_check['takeaways'], 'Added in V4 Chromeless')
            self.assertEqual(rb_check['term'], 'SE(3) Invariance')

    def test_v4_8_family_a_pip_durability_caption_drawer_orphan_and_quota(self):
        """Family A (P1-1, P1-2, P1-9, P1-10, P1-11, P2-1): PiP note reload/collapse fidelity, caption & resize live lookup, drawer avoidance, delete-last-paper purge, and full-quota immediate durability."""
        p = self.page
        self.upload(p, pdf('Alpha Family A Study', 6))
        pid = p.evaluate('st.state.current.paperId')
        p.evaluate("""async pid => {
            const { newNote } = await import('/src/state/schema.js');
            st.state.papers = st.state.papers.filter(x => x.id === pid);
            st.state.settings.demoDismissed = true;
            st.state.notes = [newNote({
                id: 'fa-n1', paperId: pid, type: 'question', quote: 'Unique1 line 1',
                text: 'Initial question note', anchor: { kind: 'pdf', page: 2, rects: [{ x: 0.1, y: 0.2, w: 0.3, h: 0.03 }] },
            })];
            st.save();
            await st.flush();
        }""", pid)

        # P1-9: Open right #assistant drawer first, then pin note via Cmd+K Tab -> all 9 grid points must hit .pip-card, not #assistant
        p.locator('#assistantRail').click()
        expect(p.locator('#assistant')).to_be_visible()
        p.keyboard.press('Control+k')
        p.fill('#cmdInput', 'Initial question note')
        p.keyboard.press('Tab')
        note_pip = p.locator('.pip-card.pip-kind-note')
        expect(note_pip).to_be_visible()
        grid_hits = p.evaluate("""() => {
            const card = document.querySelector('.pip-card.pip-kind-note');
            const b = card.getBoundingClientRect();
            const out = [];
            for (const ry of [0.15, 0.5, 0.85]) {
                for (const rx of [0.15, 0.5, 0.85]) {
                    const hit = document.elementFromPoint(b.x + b.width * rx, b.y + b.height * ry);
                    out.push(Boolean(hit && card.contains(hit)));
                }
            }
            return out;
        }""")
        self.assertEqual(grid_hits, [True] * 9)

        # P1-1: Immediate collapse + expand preserves unsaved note text, and immediate reload preserves last edit
        editor = note_pip.locator('[data-pip-note-text]')
        editor.fill('Immediate collapse check')
        note_pip.locator('[data-pip-collapse]').click()
        note_pip.locator('[data-pip-collapse]').click()
        expect(note_pip.locator('[data-pip-note-text]')).to_have_value('Immediate collapse check')

        note_pip.locator('[data-pip-note-text]').fill('Immediate reload durable note')
        p.reload()
        self.boot(p)
        p.evaluate('st.flush()')
        expect(p.locator('.pip-card.pip-kind-note [data-pip-note-text]')).to_have_value('Immediate reload durable note')
        self.assertEqual(self.disk()['notes'][0]['text'], 'Immediate reload durable note')
        p.locator('.pip-card.pip-kind-note [data-pip-close]').click()

        # P1-2: Pin page 1, customize caption, re-pin page 1 -> custom caption kept; resize viewport -> first collapse & caption edit work
        p.keyboard.press('g')
        p.locator('[data-pin-page="1"]').click()
        page_pip = p.locator('.pip-card.pip-kind-page')
        expect(page_pip.locator('img.pip-crop-img')).to_be_visible()
        page_pip.locator('[data-pip-caption]').fill('Custom Manual Fig Caption')
        p.locator('[data-pin-page="1"]').click()
        expect(page_pip.locator('[data-pip-caption]')).to_have_value('Custom Manual Fig Caption')
        p.keyboard.press('g')

        p.set_viewport_size({'width': 1024, 'height': 768})
        p.wait_for_timeout(250)
        page_pip.locator('[data-pip-collapse]').click()
        self.assertEqual(round(page_pip.bounding_box()['height']), 40)
        page_pip.locator('[data-pip-collapse]').click()
        page_pip.locator('[data-pip-caption]').fill('Updated After Resize')
        p.wait_for_timeout(320)
        self.assertEqual(
            p.evaluate('JSON.parse(localStorage.getItem("pr-v4-ui:pips"))[0].caption'),
            'Updated After Resize',
        )
        p.set_viewport_size({'width': 1440, 'height': 900})

        # P2-1 & P1-11: Under full localStorage quota, view toggle works via session memory and Quick Inspector saves at 0ms
        p.evaluate("location.hash = '#/library'")
        p.wait_for_selector('.kanban-board')
        p.locator('[data-board-mode="list"]').click()
        expect(p.locator('.kanban-lane')).to_have_count(0)
        p.evaluate("""() => {
            let n = 1024 * 1024, i = 0;
            while (n > 0) {
                try { localStorage.setItem('quota_fill_' + (i++), 'Q'.repeat(n)); }
                catch { n >>= 1; }
            }
        }""")
        p.locator('[data-board-mode="kanban"]').click()
        expect(p.locator('.kanban-lane')).to_have_count(3)

        p.locator('.kanban-card').first.click()
        p.keyboard.press('Space')
        expect(p.locator('#quickInspector')).to_be_visible()
        p.locator('#quickInspector [data-qi-rev="summary"]').fill('ZeroDelayQuotaSummary')
        p.wait_for_function("st.state.reviews[st.state.papers[0].id]?.human?.summary === 'ZeroDelayQuotaSummary'")
        p.evaluate("""() => {
            for (const k of Object.keys(localStorage)) {
                if (k.startsWith('quota_fill_')) localStorage.removeItem(k);
            }
        }""")
        p.keyboard.press('Escape')

        # P1-10: Delete the last remaining paper -> pr-v4-ui:pips, crop caches, and .pip-card DOM are 100% cleared
        p.locator(f'[data-menu="{pid}"]').click()
        p.locator('.menu [data-delete]').click()
        p.locator('#modal [data-ok]').click()
        expect(p.locator('.kanban-card')).to_have_count(0)
        residual = p.evaluate("""() => [
            JSON.parse(localStorage.getItem('pr-v4-ui:pips') || '[]').length,
            Object.keys(localStorage).filter(k => k.startsWith('pr-v4-ui:crop:')).length,
            document.querySelectorAll('.pip-card').length,
        ]""")
        self.assertEqual(residual, [0, 0, 0])

    def test_v4_9_family_b_async_pin_isolation_crop_abort_longfilm_and_selection(self):
        """Family B (P1-3, P1-4, P1-12, P2-3): Cross-paper async pin guard, crop gesture abort on Esc/pointercancel/route, 34-page filmstrip page 31 thumb, and selection/prompt Escape."""
        p = self.page
        errors = []
        p.on('pageerror', lambda e: errors.append(str(e)))
        self.upload(p, pdf('Long Paper Alpha', 34), name='alpha-long.pdf')
        expect(p.locator('#pageTotal')).to_have_text('34')
        alpha_id = p.evaluate('st.state.current.paperId')
        p.evaluate("location.hash = '#/library'")
        p.wait_for_selector('.kanban-board')
        self.upload(p, pdf('Short Paper Beta', 5), name='beta-short.pdf')
        expect(p.locator('#pageTotal')).to_have_text('5')
        beta_id = p.evaluate('st.state.current.paperId')

        # P1-12: Open 34-page Alpha, expand filmstrip, jump to page 31 -> page 31 thumbnail renders beyond old 24-page limit
        p.evaluate(f"location.hash = '#/read/' + encodeURIComponent('{alpha_id}')")
        expect(p.locator('#pageTotal')).to_have_text('34')
        p.locator('#filmstripToggle').click()
        expect(p.locator('#filmstripTrack .filmstrip-card')).to_have_count(34)
        p.locator('#filmstripTrack [data-film-page="31"]').click()
        expect(p.locator('#pageInput')).to_have_value('31')
        expect(p.locator('#filmstripTrack [data-film-page="31"] img.film-thumb')).to_be_visible()

        # P1-3: Delay whole-page pin on Alpha, switch to Beta before render resolves -> stale Alpha image must NOT land under Beta
        p.evaluate("""async () => {
            const { PdfView } = await import('/src/ui/pdfview.js');
            if (!window.__origRenderPageImg) window.__origRenderPageImg = PdfView.prototype.renderPageImage;
            const orig = window.__origRenderPageImg;
            window.__pinGateReady = false;
            const gate = new Promise(r => { window.__releaseDelayedPin = r; });
            PdfView.prototype.renderPageImage = async function (...args) {
                const res = await orig.apply(this, args);
                if (args[1] && args[1].maxWidth === 960 && !window.__pinGateUsed) {
                    window.__pinGateUsed = true;
                    window.__pinGateReady = true;
                    await gate;
                }
                return res;
            };
        }""")
        p.locator('#filmstripTrack [data-pin-page="3"]').click()
        p.wait_for_function('window.__pinGateReady === true')
        p.locator(f'[data-switch-paper="{beta_id}"]').click()
        expect(p.locator('#pageTotal')).to_have_text('5')
        p.evaluate('window.__releaseDelayedPin()')
        p.wait_for_timeout(250)
        self.assertEqual(p.locator('.pip-card').count(), 0)

        # P1-4: Mid-crop Escape cancels without creating card; pointercancel + route change leaves 0 stray document listeners or errors
        p1_box = p.locator('#doc .pdf-page[data-page="1"]').bounding_box()
        p.locator('#pipCropBtn').click()
        p.mouse.move(p1_box['x'] + 40, p1_box['y'] + 60)
        p.mouse.down()
        p.mouse.move(p1_box['x'] + 220, p1_box['y'] + 190, steps=5)
        p.keyboard.press('Escape')
        p.mouse.up()
        p.wait_for_timeout(200)
        self.assertEqual(p.locator('.pip-card').count(), 0)

        p.locator('#pipCropBtn').click()
        p.mouse.move(p1_box['x'] + 50, p1_box['y'] + 70)
        p.mouse.down()
        p.mouse.move(p1_box['x'] + 210, p1_box['y'] + 180, steps=4)
        p.evaluate("document.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 1, bubbles: true }))")
        p.evaluate("location.hash = '#/knowledge'")
        p.wait_for_selector('.v4-synthesis-workspace')
        p.mouse.up()
        p.wait_for_timeout(150)
        self.assertEqual(errors, [])

        # P2-3: Selection cleared via Selection API zeroes R.sel (pressing 'h' creates 0 highlights), and AI Prompt closes in 1 Esc
        p.evaluate(f"location.hash = '#/read/' + encodeURIComponent('{beta_id}')")
        line = p.locator('.pdf-page[data-page="1"] .textLayer span').filter(has_text='Unique1 line 2 in column 40.')
        expect(line).to_be_visible()
        b = line.bounding_box()
        p.mouse.move(b['x'] + 2, b['y'] + b['height'] / 2)
        p.mouse.down()
        p.mouse.move(b['x'] + 150, b['y'] + b['height'] / 2, steps=8)
        p.mouse.up()
        expect(p.locator('#selToolbar')).to_be_visible()
        p.locator('#selToolbar [data-act="ai-smart"]').click()
        expect(p.locator('#popover')).to_be_visible()
        p.wait_for_timeout(220)
        expect(p.locator('#selToolbar')).to_be_hidden()
        p.keyboard.press('Escape')
        expect(p.locator('#popover')).to_be_hidden()
        expect(p.locator('#selToolbar')).to_be_hidden()

        before_notes = p.evaluate('st.state.notes.length')
        p.mouse.move(b['x'] + 2, b['y'] + b['height'] / 2)
        p.mouse.down()
        p.mouse.move(b['x'] + 140, b['y'] + b['height'] / 2, steps=8)
        p.mouse.up()
        expect(p.locator('#selToolbar')).to_be_visible()
        p.evaluate('window.getSelection().removeAllRanges()')
        p.wait_for_timeout(180)
        p.keyboard.press('h')
        p.wait_for_timeout(200)
        self.assertEqual(p.evaluate('st.state.notes.length'), before_notes)

    def test_v4_10_family_c_split_shortcut_race_isolation_and_bad_pdf(self):
        """Family C (P1-5, P1-6): Ctrl+Shift+S / Meta+Shift+S split layout sync, stale right-pane PdfView isolation, and broken PDF error card."""
        p = self.page
        errors = []
        p.on('pageerror', lambda e: errors.append(str(e)))
        self.upload(p, pdf('Primary Split Alpha', 6), name='split-alpha.pdf')
        expect(p.locator('#pageTotal')).to_have_text('6')
        alpha_id = p.evaluate('st.state.current.paperId')
        p.evaluate("location.hash = '#/library'")
        p.wait_for_selector('.kanban-board')
        self.upload(p, pdf('Secondary Split Beta', 4), name='split-beta.pdf')
        expect(p.locator('#pageTotal')).to_have_text('4')
        beta_id = p.evaluate('st.state.current.paperId')
        p.evaluate(f"location.hash = '#/read/' + encodeURIComponent('{alpha_id}')")
        expect(p.locator('#pageTotal')).to_have_text('6')

        # P1-5: Ctrl+Shift+S opens side-by-side split with .is-split class and 0 errors; Meta+Shift+S closes cleanly
        p.keyboard.press('Control+Shift+s')
        expect(p.locator('#splitDoc .pdf-page canvas').first).to_be_visible()
        self.assertIn('is-split', p.locator('#readerStage').get_attribute('class') or '')
        doc_box = p.locator('#doc').bounding_box()
        split_box = p.locator('#splitDoc').bounding_box()
        self.assertGreater(split_box['x'], doc_box['x'] + 300)
        p.keyboard.press('Meta+Shift+s')
        expect(p.locator('#splitPane')).to_be_hidden()
        self.assertNotIn('is-split', p.locator('#readerStage').get_attribute('class') or '')
        self.assertEqual(errors, [])

        # P1-6a: Stale slow first split load cannot destroy a newer completed second split load
        p.evaluate("""async () => {
            const { PdfView } = await import('/src/ui/pdfview.js');
            const orig = PdfView.prototype.load;
            window.__splitWaiting = false;
            const gate = new Promise(r => { window.__resumeStaleSplit = r; });
            PdfView.prototype.load = async function (...args) {
                if (this.container?.id === 'splitDoc' && !window.__splitWaiting) {
                    window.__splitWaiting = true;
                    await gate;
                }
                return orig.apply(this, args);
            };
        }""")
        p.locator('#splitViewBtn').click()
        p.wait_for_function('window.__splitWaiting === true')
        p.locator('#splitPaperSelect').select_option(beta_id)
        expect(p.locator('#splitDoc .pdf-page')).to_have_count(4)
        p.evaluate('window.__resumeStaleSplit()')
        p.wait_for_timeout(300)
        expect(p.locator('#splitDoc .pdf-page')).to_have_count(4)
        expect(p.locator('#splitPageTotal')).to_have_text('4')

        # P1-6b: Corrupted PDF in static/IndexedDB renders graceful error card with retry & close buttons and 0 unhandled exceptions
        p.evaluate("""async () => {
            const { newPaper } = await import('/src/state/schema.js');
            const db = await import('/src/state/db.js');
            st.state.papers.push(newPaper({ id: 'corrupt-pdf', title: 'Corrupt Split Paper', hasPdf: true }));
            await db.dbPut('corrupt-pdf', new Blob(['not-a-valid-pdf'], { type: 'application/pdf' }));
        }""")
        p.locator('#splitCloseBtn').click()
        p.locator('#splitViewBtn').click()
        p.locator('#splitPaperSelect').select_option('corrupt-pdf')
        expect(p.locator('#splitDoc .split-error-card')).to_be_visible()
        expect(p.locator('#splitDoc [data-split-retry]')).to_be_visible()
        expect(p.locator('#splitPageTotal')).to_have_text('—')
        p.locator('#splitCloseBtn').click()
        expect(p.locator('#splitPane')).to_be_hidden()
        self.assertEqual(errors, [])

    def test_v4_11_family_d_mobile_390_split_and_knowledge_stream_zero_clip(self):
        """Family D (P1-7, P1-8): 390x844 vertical split fits 844px height with close/swap controls inside x<=390, and knowledge stream facets do not overflow."""
        p = self.page
        self.upload(p, pdf('Mobile Split Paper', 5))
        pid = p.evaluate('st.state.current.paperId')
        p.set_viewport_size({'width': 390, 'height': 844})

        # P1-8: #/knowledge stream mode has 0px horizontal overflow and last facet button fits inside 390px viewport
        p.evaluate("location.hash = '#/knowledge'")
        p.wait_for_selector('.v4-synthesis-workspace')
        p.locator('[data-k-mode="stream"]').first.click()
        expect(p.locator('#kStreamToolbar')).to_be_visible()
        metrics = p.evaluate("""() => {
            const view = document.getElementById('view');
            const lastBtn = document.querySelector('#kFacets .facets button:last-child');
            const r = lastBtn.getBoundingClientRect();
            return {
                viewOverflow: view.scrollWidth - view.clientWidth,
                lastLeft: r.left,
                lastRight: r.right,
            };
        }""")
        self.assertLessEqual(metrics['viewOverflow'], 0)
        self.assertGreaterEqual(metrics['lastLeft'], 0)
        self.assertLessEqual(metrics['lastRight'], 390)
        p.locator('#kFacets .facets button:last-child').click()

        # P1-7: 390x844 split view constrains both panes within 844px height and places splitNext, splitSwapBtn, splitCloseBtn inside 0..390px
        p.evaluate(f"location.hash = '#/read/' + encodeURIComponent('{pid}')")
        p.wait_for_selector('#doc .pdf-page canvas')
        p.keyboard.press('Control+Shift+s')
        expect(p.locator('#splitDoc .pdf-page canvas').first).to_be_visible()
        boxes = p.evaluate("""() => {
            const ids = ['readerStage', 'doc', 'splitPane', 'splitDoc', 'splitNext', 'splitSwapBtn', 'splitCloseBtn'];
            return Object.fromEntries(ids.map(id => [id, document.getElementById(id).getBoundingClientRect().toJSON()]));
        }""")
        self.assertLessEqual(boxes['doc']['bottom'], 430)
        self.assertLessEqual(boxes['splitPane']['bottom'], 844.5)
        self.assertLessEqual(boxes['splitDoc']['bottom'], 844.5)
        for btn_id in ('splitNext', 'splitSwapBtn', 'splitCloseBtn'):
            self.assertGreaterEqual(boxes[btn_id]['left'], 0, f'{btn_id} left < 0')
            self.assertLessEqual(boxes[btn_id]['right'], 390, f'{btn_id} right > 390')
        p.locator('#splitCloseBtn').click()
        expect(p.locator('#splitPane')).to_be_hidden()

    def test_v4_12_family_e_cmdk_unclear_events_same_route_matrix_and_bib_marks(self):
        """Family E (P1-13, P2-2, P2-4): Cmd+K indexes unclear events & deep-jumps, highlights bibliography matches with <mark>, and switches stream -> matrix in-place."""
        p = self.page
        self.upload(p, pdf('UniqueBibTitle Holographic Force', 5))
        pid = p.evaluate('st.state.current.paperId')
        p.evaluate("""async pid => {
            const { newEvent, newNote } = await import('/src/state/schema.js');
            const paper = st.state.papers.find(x => x.id === pid);
            paper.authors = 'DrUniqueAuthor';
            paper.tags = ['UniqueTagRobotics'];
            st.state.notes.push(newNote({
                id: 'fe-n1', paperId: pid, type: 'comment', quote: 'ordinary quote', text: 'ordinary comment',
                anchor: { kind: 'pdf', page: 2, rects: [{ x: 0.1, y: 0.2, w: 0.3, h: 0.03 }] },
            }));
            st.state.events.push(newEvent({
                id: 'fe-ev1', paperId: pid, action: 'explain', feedback: 'unclear',
                question: 'WhyUnclearRiccatiDiverges', quote: 'Unique4 line 2', response: 'Explanation',
                anchor: { kind: 'pdf', page: 4, rects: [{ x: 0.1, y: 0.25, w: 0.4, h: 0.03 }] },
            }));
            st.save();
            await st.flush();
        }""", pid)

        # P2-2: In #/knowledge stream mode, running Cmd+K 'matrix' switches immediately to matrix mode on the same route
        p.evaluate("location.hash = '#/knowledge'")
        p.wait_for_selector('.v4-synthesis-workspace')
        p.locator('[data-k-mode="stream"]').first.click()
        expect(p.locator('[data-k-mode="matrix"]').first).to_have_attribute('aria-pressed', 'false')
        p.keyboard.press('Control+k')
        p.fill('#cmdInput', 'matrix')
        p.keyboard.press('Enter')
        expect(p.locator('[data-k-mode="matrix"]').first).to_have_attribute('aria-pressed', 'true')
        self.assertGreaterEqual(p.locator('[data-matrix-paper]').count(), 1)

        # P2-4: Searching bibliography-only terms (title, author, tag) renders <mark class="cmd-mark"> in right preview pane
        for bib_query in ('UniqueBibTitle', 'DrUniqueAuthor', 'UniqueTagRobotics'):
            p.keyboard.press('Control+k')
            p.fill('#cmdInput', bib_query)
            expect(p.locator('#cmdPreview mark.cmd-mark').first).to_contain_text(bib_query)
            p.keyboard.press('Escape')

        # P1-13: Searching unclear event question hits in Cmd+K and Enter deep-jumps straight to page 4
        p.keyboard.press('Control+k')
        p.fill('#cmdInput', 'WhyUnclearRiccatiDiverges')
        expect(p.locator('.cmd-item.is-active')).to_contain_text('WhyUnclearRiccatiDiverges')
        expect(p.locator('#cmdPreview mark.cmd-mark').first).to_contain_text('WhyUnclearRiccatiDiverges')
        p.keyboard.press('Enter')
        expect(p.locator('#pageInput')).to_have_value('4')


if __name__=='__main__':
    unittest.main(verbosity=2)
