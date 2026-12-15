import unittest

from spawn_clipper.policy import PolicyError, refuse_publish_environment


class RefuseSocialPublishEnvTest(unittest.TestCase):
    def test_social_publish_enabled_is_refused(self):
        with self.assertRaises(PolicyError):
            refuse_publish_environment({"SOCIAL_PUBLISH": "1"})
        with self.assertRaises(PolicyError):
            refuse_publish_environment({"SOCIAL_PUBLISH": "true"})

    def test_social_publish_disabled_is_allowed(self):
        refuse_publish_environment({})
        refuse_publish_environment({"SOCIAL_PUBLISH": "0"})
        refuse_publish_environment({"SOCIAL_PUBLISH": "false"})


if __name__ == "__main__":
    unittest.main()
