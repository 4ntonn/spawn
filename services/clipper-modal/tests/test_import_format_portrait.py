"""Exercise the deployed yt-dlp selector on local rendition metadata only."""
import unittest
from spawn_clipper.importer import YTDLP_FORMAT

try:
    from yt_dlp import YoutubeDL
except ImportError:
    YoutubeDL = None


@unittest.skipUnless(YoutubeDL, "yt-dlp from the import image is required")
class ImportFormatPortraitTest(unittest.TestCase):
    def select(self, sizes, codec="avc1.64001f"):
        formats=[]
        for i,(width,height) in enumerate(sizes):
            formats.append({"format_id":str(i),"url":f"https://example.invalid/{i}.mp4",
                "ext":"mp4","width":width,"height":height,"aspect_ratio":width/height,
                "vcodec":codec,"acodec":"mp4a.40.2","fps":30,"tbr":(width*height)/1000})
        with YoutubeDL({"format":YTDLP_FORMAT,"quiet":True,"skip_download":True,"no_warnings":True}) as ydl:
            result=ydl.process_ie_result({"id":"local-fixture","title":"local fixture","formats":formats},download=False)
        return result["width"],result["height"]

    def test_portrait_download_uses_480_short_side(self):
        self.assertEqual(self.select([(240,426),(360,640),(480,854),(720,1280),(1080,1920)]),(480,854))

    def test_landscape_and_square_controls(self):
        self.assertEqual(self.select([(426,240),(640,360),(854,480),(1280,720),(1920,1080)]),(854,480))
        self.assertEqual(self.select([(240,240),(480,480),(720,720)]),(480,480))

    def test_other_codec_and_small_portrait_controls(self):
        self.assertEqual(self.select([(240,426),(480,854),(720,1280)],codec="vp09.00.51.08"),(480,854))
        self.assertEqual(self.select([(240,426)]),(240,426))


if __name__ == "__main__": unittest.main()
