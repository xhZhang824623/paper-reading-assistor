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
                p.locator('#transBtn').click()
                p.evaluate('st.flush()')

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


if __name__=='__main__':
    unittest.main(verbosity=2)
